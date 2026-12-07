# HBase shell script (JRuby), run by create-tables.ps1 as:
#   hbase shell -n < create-tables.rb
# Creates the three ReviewScope tables when they are missing. It never drops,
# disables or truncates a table, so re-running it keeps all data.

# business_id values are 22-character URL-safe base64 tokens. Their first byte
# is spread evenly over '-', 0-9, A-Z, '_', a-z (64 values in byte order), so
# these three split points cut the key space into four equal regions.
BUSINESS_SPLITS = ['F', 'V', 'k']

TABLES = [
  ['business_review_stats', 'y', BUSINESS_SPLITS],
  ['global_review_stats', 'r', []],
  ['pipeline_meta', 'm', []]
]

TABLES.each do |name, family, splits|
  if exists(name)
    puts "EXISTS #{name}"
  elsif splits.empty?
    create name, { NAME => family, VERSIONS => 1 }
    puts "CREATED #{name}"
  else
    create name, { NAME => family, VERSIONS => 1 }, SPLITS => splits
    puts "CREATED #{name} with #{splits.length + 1} regions"
  end

  descriptor = get_table(name).table.getDescriptor
  column_family = descriptor.getColumnFamily(family.to_java_bytes)
  raise "#{name} exists but has no column family '#{family}'" if column_family.nil?

  if column_family.getMaxVersions != 1
    # Online schema change. It only lowers the number of kept versions.
    alter name, { NAME => family, VERSIONS => 1 }
    puts "ALTERED #{name}: #{family} VERSIONS => 1"
  end

  descriptor = get_table(name).table.getDescriptor
  families = descriptor.getColumnFamilyNames.map { |bytes| String.from_java_bytes(bytes) }
  versions = descriptor.getColumnFamily(family.to_java_bytes).getMaxVersions
  puts "TABLE #{name} families=#{families.sort.join(',')} versions=#{versions}"
end

nil
