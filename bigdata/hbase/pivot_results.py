"""Pivot the MapReduce outputs into ImportTsv input files for HBase.

Runs INSIDE rs-namenode (python3 + the hdfs CLI), started by load-results.ps1:

    python3 pivot_results.py WORK_DIR [--count-input]

Reads   /reviewscope/output/business_year/part-*  business_id year count stars_sum useful_sum
        /reviewscope/output/global_year/part-*    year stars count
Writes  WORK_DIR/out/business_review_stats.tsv    one line per business, all years
        WORK_DIR/out/business_review_stats.columns
        WORK_DIR/out/global_review_stats.tsv      one line per year, star_1..star_5
        WORK_DIR/out/global_review_stats.columns

Output A is partitioned by (business_id, year), so one business's years can be
spread over several part files. The pivot therefore groups in memory; for the
Yelp data that is about 1M (business, year) pairs.

Every line is validated and the two outputs are cross-checked (same years,
same review totals, same star sums per year). Any problem exits with status 1
before HBase is touched. Logs go to stderr; the last stdout line is JSON.
"""
import json
import os
import re
import subprocess
import sys
import time

BUSINESS_DIR = "/reviewscope/output/business_year"
GLOBAL_DIR = "/reviewscope/output/global_year"
INPUT_GLOB = "/reviewscope/input/reviews/part-*.tsv"
YEAR = re.compile(rb"[0-9]{4}\Z")
NUMBER = re.compile(rb"[0-9]+\Z")
MAX_REPORTED_ERRORS = 5


class PivotError(Exception):
    pass


def log(message):
    sys.stderr.write("[pivot] %s\n" % message)
    sys.stderr.flush()


def hdfs_success(directory):
    return subprocess.call(["hdfs", "dfs", "-test", "-e", directory + "/_SUCCESS"]) == 0


def hdfs_cat(pattern):
    """Yield the raw lines of all HDFS files matching pattern."""
    process = subprocess.Popen(["hdfs", "dfs", "-cat", pattern], stdout=subprocess.PIPE)
    try:
        for line in process.stdout:
            yield line
    finally:
        process.stdout.close()
        status = process.wait()
    if status != 0:
        raise PivotError("hdfs dfs -cat %s failed with exit code %d" % (pattern, status))


def count_lines(pattern):
    lines, last = 0, b"\n"
    process = subprocess.Popen(["hdfs", "dfs", "-cat", pattern], stdout=subprocess.PIPE)
    while True:
        chunk = process.stdout.read(1 << 20)
        if not chunk:
            break
        lines += chunk.count(b"\n")
        last = chunk[-1:]
    process.stdout.close()
    if process.wait() != 0:
        raise PivotError("hdfs dfs -cat %s failed" % pattern)
    return lines + (0 if last == b"\n" else 1)


class Errors:
    def __init__(self, source):
        self.source, self.count = source, 0

    def add(self, number, line, reason):
        self.count += 1
        if self.count <= MAX_REPORTED_ERRORS:
            log("%s line %d: %s: %r" % (self.source, number, reason, line[:200]))

    def check(self):
        if self.count:
            raise PivotError("%d invalid line(s) in %s" % (self.count, self.source))


def number(field):
    if not NUMBER.match(field):
        raise ValueError("not a non-negative integer")
    return int(field)


def business_key(field):
    text = field.decode("utf-8")  # UnicodeDecodeError is a ValueError
    if not text or any(ord(char) < 32 for char in text):
        raise ValueError("empty business_id or control character")
    return text


def read_business_year():
    errors = Errors(BUSINESS_DIR)
    businesses = {}
    year_reviews, year_stars = {}, {}
    pairs = 0
    for line_number, raw in enumerate(hdfs_cat(BUSINESS_DIR + "/part-*"), 1):
        fields = raw.rstrip(b"\n").split(b"\t")
        try:
            if len(fields) != 5:
                raise ValueError("expected 5 tab-separated fields, got %d" % len(fields))
            business = business_key(fields[0])
            if not YEAR.match(fields[1]):
                raise ValueError("year is not 4 digits")
            year = fields[1].decode("ascii")
            count, stars, useful = number(fields[2]), number(fields[3]), number(fields[4])
            if count < 1 or not count <= stars <= 5 * count:
                raise ValueError("count must be >= 1 and stars_sum within [count, 5*count]")
            years = businesses.setdefault(business, {})
            if year in years:
                raise ValueError("duplicate (business_id, year)")
        except ValueError as error:
            errors.add(line_number, raw, error)
            continue
        years[year] = (count, stars, useful)
        year_reviews[year] = year_reviews.get(year, 0) + count
        year_stars[year] = year_stars.get(year, 0) + stars
        pairs += 1
    errors.check()
    return businesses, pairs, year_reviews, year_stars


def read_global_year():
    errors = Errors(GLOBAL_DIR)
    years = {}
    for line_number, raw in enumerate(hdfs_cat(GLOBAL_DIR + "/part-*"), 1):
        fields = raw.rstrip(b"\n").split(b"\t")
        try:
            if len(fields) != 3:
                raise ValueError("expected 3 tab-separated fields, got %d" % len(fields))
            if not YEAR.match(fields[0]):
                raise ValueError("year is not 4 digits")
            year = fields[0].decode("ascii")
            stars, count = number(fields[1]), number(fields[2])
            if not 1 <= stars <= 5 or count < 1:
                raise ValueError("stars must be 1-5 and count >= 1")
            histogram = years.setdefault(year, [0, 0, 0, 0, 0])
            if histogram[stars - 1]:
                raise ValueError("duplicate (year, stars)")
        except ValueError as error:
            errors.add(line_number, raw, error)
            continue
        histogram[stars - 1] = count
    errors.check()
    return years


def cross_check(year_reviews, year_stars, global_years):
    """Both outputs come from the same input, so their totals must agree."""
    if set(year_reviews) != set(global_years):
        raise PivotError("business_year and global_year contain different years: %s vs %s"
                         % (sorted(year_reviews), sorted(global_years)))
    for year in sorted(global_years):
        histogram = global_years[year]
        reviews = sum(histogram)
        stars = sum((index + 1) * value for index, value in enumerate(histogram))
        if reviews != year_reviews[year] or stars != year_stars[year]:
            raise PivotError("year %s: business_year has %d reviews / %d stars, global_year %d / %d"
                             % (year, year_reviews[year], year_stars[year], reviews, stars))


def write_text(path, text):
    with open(path, "wb") as handle:
        handle.write(text.encode("utf-8"))


def write_business(out_dir, businesses, years):
    columns = ["HBASE_ROW_KEY"]
    for year in years:
        columns += ["y:c_" + year, "y:s_" + year, "y:u_" + year]
    write_text(os.path.join(out_dir, "business_review_stats.columns"), ",".join(columns))
    # Years without reviews stay empty; ImportTsv skips empty fields, so the row
    # only gets cells for years in which the business was reviewed.
    empty = ("", "", "")
    with open(os.path.join(out_dir, "business_review_stats.tsv"), "wb") as handle:
        for business in sorted(businesses):
            values = businesses[business]
            fields = [business]
            for year in years:
                if year in values:
                    fields.extend(str(value) for value in values[year])
                else:
                    fields.extend(empty)
            handle.write(("\t".join(fields) + "\n").encode("utf-8"))


def write_global(out_dir, global_years):
    columns = ["HBASE_ROW_KEY"] + ["r:star_%d" % stars for stars in range(1, 6)]
    write_text(os.path.join(out_dir, "global_review_stats.columns"), ",".join(columns))
    # All five star counts are written, including zeros, so every year row has
    # the same five cells.
    with open(os.path.join(out_dir, "global_review_stats.tsv"), "wb") as handle:
        for year in sorted(global_years):
            fields = [year] + [str(value) for value in global_years[year]]
            handle.write(("\t".join(fields) + "\n").encode("ascii"))


def main(argv):
    if len(argv) not in (2, 3) or (len(argv) == 3 and argv[2] != "--count-input"):
        raise PivotError("usage: pivot_results.py WORK_DIR [--count-input]")
    started = time.time()
    out_dir = os.path.join(argv[1], "out")
    os.makedirs(out_dir)

    for directory in (BUSINESS_DIR, GLOBAL_DIR):
        if not hdfs_success(directory):
            raise PivotError("%s/_SUCCESS is missing. Run bigdata/mapreduce/run-jobs.ps1 first." % directory)

    log("reading " + BUSINESS_DIR)
    businesses, pairs, year_reviews, year_stars = read_business_year()
    log("reading " + GLOBAL_DIR)
    global_years = read_global_year()
    if not businesses or not global_years:
        raise PivotError("The MapReduce outputs are empty.")
    cross_check(year_reviews, year_stars, global_years)

    years = sorted(global_years)
    write_business(out_dir, businesses, years)
    write_global(out_dir, global_years)

    input_rows = None
    if len(argv) == 3:
        log("counting exported rows in " + INPUT_GLOB)
        input_rows = count_lines(INPUT_GLOB)

    summary = {
        "businessRows": len(businesses),
        "globalRows": len(global_years),
        "businessYearRows": pairs,
        "businessCells": 3 * pairs,
        "reviews": sum(year_reviews.values()),
        "firstYear": years[0],
        "lastYear": years[-1],
        "inputRows": input_rows,
        "seconds": round(time.time() - started, 1),
    }
    log("%d businesses, %d (business, year) pairs, %d years %s-%s, %d reviews"
        % (len(businesses), pairs, len(years), years[0], years[-1], summary["reviews"]))
    sys.stdout.write(json.dumps(summary, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    try:
        main(sys.argv)
    except (PivotError, OSError) as error:
        log("ERROR: %s" % error)
        sys.exit(1)
