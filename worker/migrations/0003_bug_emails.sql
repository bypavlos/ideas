-- emails to people who left an address on a report, when the report moves. each address gets a
-- random token for the stop link in those emails: whoever has the link can stop them, and stopping
-- forgets the address. the status can now also be notbug ("not a bug"), next to rejected ("closed")

alter table bugs add column email_token text;
