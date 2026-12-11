-- the ideas board, one per app. a voter is one install of an app, as a random id: it gets a row
-- once it posts, votes or reports, and a `seen` row for each day it opens the app (kept 90 days).
-- no ip addresses and no names, anywhere

create table ideas (
	-- 10 characters of lowercase base32
	id text primary key,
	app text not null,
	title text not null,
	body text not null default '',
	-- waiting, idea, planned, working, done or declined. rejected and merged ones stay, for the
	-- posting limits, but nothing shows them
	status text not null,
	note text,
	shipped_in text,
	-- the voter who posted it, null for one the admin added
	author text,
	created_at integer not null,
	approved_at integer,
	status_at integer not null,
	-- json, [{ "status", "at" }] oldest first, from approval on
	history text not null default '[]',
	merged_into text
);
create index ideas_by_status on ideas (app, status);
create index ideas_by_author on ideas (app, author, created_at);

create table votes (
	idea text not null,
	voter text not null,
	app text not null,
	created_at integer not null,
	primary key (idea, voter)
);
create index votes_by_voter on votes (app, voter);

-- only voters who posted, voted or reported. reading the board never makes or touches a row
create table voters (
	app text not null,
	voter text not null,
	device text,
	version text,
	-- two letters, from cloudflare
	country text,
	-- votes cast on vote_day (utc), for the daily limit
	vote_day text,
	vote_count integer not null default 0,
	primary key (app, voter)
);

-- the days a voter opened the app, only for voters with a vote or a post
create table seen (
	app text not null,
	voter text not null,
	-- yyyy-mm-dd, utc
	day text not null,
	version text,
	device text,
	country text,
	primary key (app, voter, day)
);
create index seen_by_day on seen (day);

create table reports (
	idea text not null,
	voter text not null,
	reason text,
	created_at integer not null,
	primary key (idea, voter)
);
