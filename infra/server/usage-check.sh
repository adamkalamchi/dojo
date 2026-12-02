# Run on the server (via ssm.sh): what dojo really uses, to size the server: disk, memory, data sizes, database.
df -h / | tail -1
free -g | head -2
du -sh /var/lib/dojo/archive /var/lib/dojo /var/lib/postgresql 2>/dev/null
sudo -u postgres psql -At -c "select 'database ' || pg_size_pretty(pg_database_size('dojo'))"
uptime
