#!/usr/bin/env bash
set -euo pipefail

work_dir=$1
input='/reviewscope/input/reviews/part-*.tsv'
output_root=/reviewscope/output

find_streaming_jar() {
    local hadoop_bin root jar
    hadoop_bin=$(readlink -f "$(command -v hadoop)")
    for root in "${HADOOP_MAPRED_HOME:-}" "${HADOOP_HOME:-}" "${hadoop_bin%/bin/hadoop}" /usr/lib/hadoop-mapreduce; do
        [[ -n "$root" ]] || continue
        for jar in "$root"/share/hadoop/mapreduce/hadoop-streaming-*.jar "$root"/hadoop-streaming-*.jar; do
            case "$jar" in
                *-sources.jar|*-javadoc.jar|*-tests.jar) continue ;;
            esac
            if [[ -f "$jar" ]]; then
                printf '%s\n' "$jar"
                return 0
            fi
        done
    done
    echo 'Could not find a Hadoop Streaming JAR in the Hadoop installation.' >&2
    return 1
}

read_counter() {
    local log=$1 name=$2
    awk -F= -v name="$name" '
        $1 ~ ("^[[:space:]]*" name "$") && $2 ~ /^[0-9]+$/ { value = $2 }
        END { if (value != "") print value; else exit 1 }
    ' "$log"
}

run_job() {
    local job=$1 reducers=$2
    local output="$output_root/$job" log="$work_dir/$job.log"
    local started=$SECONDS input_rows bad_lines output_rows stored_rows stored_reviews
    local mapper="python3 mapper.py $job" reducer="python3 reducer.py $job"

    printf 'Running %s with %s reducer(s)\n' "$job" "$reducers" >&2
    hadoop jar "$jar" \
        -D "mapreduce.job.name=ReviewScope $job" \
        -D "mapreduce.job.reduces=$reducers" \
        -D mapreduce.output.fileoutputformat.compress=false \
        -D mapreduce.output.textoutputformat.separator=$'\t' \
        -D mapreduce.fileoutputcommitter.marksuccessfuljobs=true \
        -D stream.num.map.output.key.fields=2 \
        -D stream.num.reduce.output.key.fields=2 \
        -files "file://$work_dir/mapper.py,file://$work_dir/reducer.py" \
        -input "$input" -output "$output" \
        -mapper "$mapper" -combiner "$reducer" -reducer "$reducer" \
        2>&1 | tee "$log" >&2 || return 1

    if ! hdfs dfs -test -f "$output/_SUCCESS"; then
        printf 'Missing completion marker: %s/_SUCCESS\n' "$output" >&2
        return 1
    fi

    if ! input_rows=$(read_counter "$log" 'Map input records') || \
       ! output_rows=$(read_counter "$log" 'Reduce output records'); then
        printf '%s: Hadoop did not report the expected record counters.\n' "$job" >&2
        return 1
    fi
    # Hadoop omits a custom counter if no task incremented it.
    bad_lines=$(read_counter "$log" bad_lines || printf '0\n')

    local totals
    totals=$(hdfs dfs -cat "$output/part-*" | awk -F '\t' '
        { rows++; reviews += $3 }
        END { printf "%.0f %.0f\n", rows, reviews }
    ') || return 1
    read -r stored_rows stored_reviews <<< "$totals"
    if (( stored_rows != output_rows || stored_reviews != input_rows - bad_lines )); then
        printf '%s: HDFS rows or summed review counts disagree with Hadoop counters.\n' "$job" >&2
        return 1
    fi

    printf '%s: map input records=%s, bad_lines=%s, reduce output records=%s, valid reviews=%s, elapsed=%ss\n' \
        "$job" "$input_rows" "$bad_lines" "$output_rows" "$stored_reviews" "$((SECONDS - started))" >&2
    printf '%s\n' "$stored_rows"
}

SECONDS=0
jar=$(find_streaming_jar)
if ! hdfs dfs -count "$input" | awk '$1 == 0 && $2 == 1 && $3 > 0 { found = 1 } END { exit !found }'; then
    printf 'No nonempty input file readable at %s. Run the exporter first.\n' "$input" >&2
    exit 1
fi

hdfs dfs -rm -r -f "$output_root/business_year" "$output_root/global_year" >&2
business_rows=$(run_job business_year 4)
global_rows=$(run_job global_year 1)
printf 'RESULT {"businessRows":%s,"globalRows":%s,"seconds":%s}\n' "$business_rows" "$global_rows" "$SECONDS"
