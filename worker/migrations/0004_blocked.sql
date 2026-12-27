-- senders the admin blocked, one row per install and app: their new ideas, votes and idea reports
-- are refused. what they sent before stays, and their bug reports still come in. unblocking deletes
-- the row

create table blocked (
	app text not null,
	voter text not null,
	created_at integer not null,
	primary key (app, voter)
);
