import argparse
import re
import sys


YEAR = re.compile(r"[0-9]{4}")
INTEGER = re.compile(r"[+-]?[0-9]+")


def parse_review(line):
    business_id, year, stars, useful = line.rstrip("\r\n").split("\t")
    if not business_id or not YEAR.fullmatch(year):
        raise ValueError("Invalid business ID or year")
    if not INTEGER.fullmatch(stars) or not INTEGER.fullmatch(useful):
        raise ValueError("Invalid integer")

    stars, useful = int(stars), int(useful)
    if not 1 <= stars <= 5 or useful < 0:
        raise ValueError("Value out of range")
    return business_id, year, stars, useful


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("job", choices=("business_year", "global_year"))
    job = parser.parse_args().job

    for raw_line in sys.stdin.buffer:
        try:
            business_id, year, stars, useful = parse_review(raw_line.decode("utf-8"))
        except ValueError:
            print("reporter:counter:reviewscope,bad_lines,1", file=sys.stderr)
            continue

        if job == "business_year":
            row = f"{business_id}\t{year}\t1\t{stars}\t{useful}\n"
        else:
            row = f"{year}\t{stars}\t1\n"
        sys.stdout.buffer.write(row.encode("utf-8"))


if __name__ == "__main__":
    main()
