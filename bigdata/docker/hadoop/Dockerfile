# Hadoop 3.3.6 (HDFS + YARN + MapReduce) with python3 for Hadoop Streaming.
FROM apache/hadoop:3.3.6

USER root
# The base image is CentOS 7, whose repositories moved to vault.centos.org.
RUN sed -i -e 's/^mirrorlist/#mirrorlist/' -e 's|^#baseurl=http://mirror.centos.org|baseurl=http://vault.centos.org|' /etc/yum.repos.d/CentOS-*.repo \
 && yum install -y python3 \
 && yum clean all \
 && rm -rf /var/cache/yum

ENV HADOOP_HOME=/opt/hadoop \
    HADOOP_MAPRED_HOME=/opt/hadoop

# The streaming jar ships in share/hadoop/tools/lib. Link it into share/hadoop/mapreduce
# too, so scripts that look in either place find it.
RUN ln -s ../tools/lib/hadoop-streaming-3.3.6.jar /opt/hadoop/share/hadoop/mapreduce/hadoop-streaming-3.3.6.jar \
 && mkdir -p /data/hadoop/nn /data/hadoop/dn /data/hadoop/nm /var/log/hadoop \
 && chown -R hadoop:users /data/hadoop /var/log/hadoop

COPY conf/ /opt/hadoop/etc/hadoop/
COPY entrypoint-namenode.sh /usr/local/bin/entrypoint-namenode.sh
# Strip CR in case Git on Windows checked the script out with CRLF line endings.
RUN sed -i 's/\r$//' /usr/local/bin/entrypoint-namenode.sh && chmod 755 /usr/local/bin/entrypoint-namenode.sh

USER hadoop
WORKDIR /opt/hadoop