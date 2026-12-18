#!/usr/bin/env bash
# Runs INSIDE rs-hbase. The PowerShell scripts copy it there with docker cp.
#
#   hbase-tasks.sh create-tables WORK_DIR
#       Runs WORK_DIR/create-tables.rb in the HBase shell.
#   hbase-tasks.sh load WORK_DIR BUSINESS_ROWS GLOBAL_ROWS
#       Truncates the two stats tables, bulk loads WORK_DIR/data/*.tsv with
#       ImportTsv + completebulkload, and counts the rows HBase now holds.
#
# Progress goes to stderr. The last stdout line of "load" is a JSON summary.
set -euo pipefail

log() { printf '[rs-hbase] %s\n' "$*" >&2; }
fail() { log "ERROR: $*"; exit 1; }

hbase_bin=$(command -v hbase || true)
if [[ -z "$hbase_bin" && -x "${HBASE_HOME:-/nonexistent}/bin/hbase" ]]; then
    hbase_bin=$HBASE_HOME/bin/hbase
fi
[[ -n "$hbase_bin" ]] || fail 'Cannot find the hbase command (PATH or HBASE_HOME).'

# Runs an HBase shell script non-interactively. -n makes the shell exit with a
# non-zero status on the first error instead of continuing.
hbase_shell() {
    local script=$1 output=$2
    if ! "$hbase_bin" shell -n < "$script" > "$output" 2>&1; then
        tail -n 40 "$output" >&2
        fail "HBase shell script $(basename "$script") failed (output above)."
    fi
}

# Prints the last value of a Hadoop job counter found in a log file.
counter() {
    awk -F= -v name="$2" '
        $1 ~ ("^[[:space:]]*" name "$") && $2 ~ /^[0-9]+$/ { value = $2 }
        END { if (value != "") print value; else exit 1 }
    ' "$1"
}

cmd_create_tables() {
    local work=$1
    hbase_shell "$work/create-tables.rb" "$work/create-tables.log"
    grep -E '^(EXISTS|CREATED|ALTERED|TABLE) ' "$work/create-tables.log" ||
        fail 'The HBase shell did not report any table.'
}

# ImportTsv writes HFiles (no Put RPCs); completebulkload then hands them to
# the region servers, which adopt them as store files.
bulk_load() {
    local work=$1 table=$2 expected=$3
    local tsv=$work/data/$table.tsv hfiles=$work/hfiles/$table
    local import_log=$work/$table.importtsv.log load_log=$work/$table.bulkload.log
    local columns started=$SECONDS lines bad

    [[ -s $tsv && -s $work/data/$table.columns ]] || fail "Missing input files for $table."
    columns=$(< "$work/data/$table.columns")

    log "ImportTsv $table: $expected rows -> HFiles"
    # Local MapReduce on purpose: 150K wide rows need no YARN job, and file://
    # paths keep this independent of where rs-hbase stores its own data.
    if ! "$hbase_bin" org.apache.hadoop.hbase.mapreduce.ImportTsv \
        -Dfs.defaultFS=file:/// \
        -Dmapreduce.framework.name=local \
        -Dmapreduce.job.name="ReviewScope ImportTsv $table" \
        -Dimporttsv.columns="$columns" \
        -Dimporttsv.skip.empty.columns=true \
        -Dimporttsv.skip.bad.lines=false \
        -Dimporttsv.bulk.output="file://$hfiles" \
        "$table" "file://$tsv" > "$import_log" 2>&1; then
        tail -n 60 "$import_log" >&2
        fail "ImportTsv failed for $table (log above)."
    fi
    lines=$(counter "$import_log" 'Map input records') ||
        fail "ImportTsv for $table did not report 'Map input records'."
    bad=$(counter "$import_log" 'Bad Lines' || printf '0')
    if (( lines != expected || bad != 0 )); then
        fail "ImportTsv for $table read $lines lines with $bad bad lines; expected $expected and 0."
    fi

    log "completebulkload $table"
    # HBase 2.1 has no 'hbase completebulkload' alias; call the tool class.
    # Region servers may run as another user than docker exec.
    chmod -R a+rwX "$work/hfiles"
    if ! "$hbase_bin" org.apache.hadoop.hbase.tool.LoadIncrementalHFiles "file://$hfiles" "$table" > "$load_log" 2>&1; then
        tail -n 60 "$load_log" >&2
        fail "completebulkload failed for $table (log above)."
    fi
    log "$table loaded in $((SECONDS - started)) s"
}

cmd_load() {
    local work=$1 expected_business=$2 expected_global=$3
    local business global truncate_seconds import_seconds count_seconds

    [[ $expected_business =~ ^[0-9]+$ && $expected_global =~ ^[0-9]+$ ]] ||
        fail 'Expected row counts must be integers.'
    chmod -R a+rwX "$work"
    SECONDS=0

    # Truncate first so a re-run never keeps rows or year columns from an older
    # run. truncate_preserve keeps the pre-split regions. pipeline_meta stays.
    log 'Truncating business_review_stats and global_review_stats'
    cat > "$work/truncate.rb" <<'EOF'
truncate_preserve 'business_review_stats'
truncate_preserve 'global_review_stats'
EOF
    hbase_shell "$work/truncate.rb" "$work/truncate.log"
    truncate_seconds=$SECONDS

    bulk_load "$work" business_review_stats "$expected_business"
    bulk_load "$work" global_review_stats "$expected_global"
    import_seconds=$((SECONDS - truncate_seconds))

    log 'Counting rows stored in HBase'
    cat > "$work/count.rb" <<'EOF'
business = count('business_review_stats', INTERVAL => 1000000000, CACHE => 10000)
global = count('global_review_stats', INTERVAL => 1000000000, CACHE => 1000)
puts "ROWCOUNT #{business} #{global}"
EOF
    hbase_shell "$work/count.rb" "$work/count.log"
    read -r business global < <(awk '$1 == "ROWCOUNT" { print $2, $3 }' "$work/count.log") || true
    [[ ${business:-} =~ ^[0-9]+$ && ${global:-} =~ ^[0-9]+$ ]] ||
        fail 'Could not read the row counts from the HBase shell.'
    count_seconds=$((SECONDS - truncate_seconds - import_seconds))
    log "HBase holds $business business rows and $global global rows"

    printf '{"businessRows":%s,"globalRows":%s,"truncateSeconds":%s,"importSeconds":%s,"countSeconds":%s}\n' \
        "$business" "$global" "$truncate_seconds" "$import_seconds" "$count_seconds"
}

case "${1:-}" in
    create-tables) [[ $# -eq 2 ]] || fail 'usage: create-tables WORK_DIR'; cmd_create_tables "$2" ;;
    load) [[ $# -eq 4 ]] || fail 'usage: load WORK_DIR BUSINESS_ROWS GLOBAL_ROWS'; cmd_load "$2" "$3" "$4" ;;
    *) fail "unknown command '${1:-}' (expected create-tables or load)" ;;
esac
