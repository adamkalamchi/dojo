# Run on the server (via ssm.sh): how many names the private-name list should hold, by kind (counts only, no names).
sudo -u postgres psql -d dojo -At -c "
select 'people with two-word names, 2+ sessions: ' || count(*) from people where name like '% %' and (sessions >= 2 or me);
select 'people total: ' || count(*) || ', with sessions > 0: ' || count(*) filter (where sessions > 0) from people;
select 'companies 2+ sessions: ' || count(*) from companies where length(name) >= 5 and sessions >= 2;
select 'places 2+ sessions: ' || count(*) from places where length(name) >= 5 and sessions >= 2;"
