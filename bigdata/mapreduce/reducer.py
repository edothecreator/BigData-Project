import argparse
import sys
from itertools import groupby
from operator import itemgetter


def split_record(line):
    first, second, values = line.rstrip(b"\r\n").split(b"\t", 2)
    return first + b"\t" + second, values.split(b"\t")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("job", choices=("business_year", "global_year"))
    job = parser.parse_args().job
    value_count = 3 if job == "business_year" else 1

    records = map(split_record, sys.stdin.buffer)
    for key, group in groupby(records, key=itemgetter(0)):
        totals = [0] * value_count
        for _, values in group:
            if len(values) != value_count:
                raise ValueError("Wrong number of aggregate values")
            for index, value in enumerate(values):
                totals[index] += int(value)

        result = "\t".join(map(str, totals)).encode("ascii")
        sys.stdout.buffer.write(key + b"\t" + result + b"\n")


if __name__ == "__main__":
    main()
