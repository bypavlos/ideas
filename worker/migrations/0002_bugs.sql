-- bug reports, sent from the apps. the reporter is an install's voter id, as for ideas, and the
-- device pool it was in, as a tag the app derives one way from the pool's key, so the devices of a
-- pool see each other's reports and nobody else can. no ip addresses here either

create table bugs (
	-- 10 characters of lowercase base32, like an idea's
	id text primary key,
	app text not null,
	-- the first line of the body, until the admin renames it
	title text not null,
	-- what went wrong, and how to make it happen again
	body text not null,
	steps text not null default '',
	-- only if the person gave one. only the admin page shows it
	email text,
	-- new, planned, working, fixed or rejected
	status text not null,
	note text,
	shipped_in text,
	reporter text not null,
	pool text,
	-- json, an object of short strings the app sends: model, os, version, build, locale...
	device text not null default '{}',
	logs text,
	version text,
	country text,
	created_at integer not null,
	status_at integer not null,
	-- json, [{ "status", "at" }] oldest first, starting with new
	history text not null default '[]',
	-- the github issue, "owner/repo#123", once there is one
	issue text
);
create index bugs_by_app on bugs (app, status, created_at);
create index bugs_by_reporter on bugs (app, reporter, created_at);
create index bugs_by_pool on bugs (app, pool);

-- screenshots, at most 3 a report. in d1, since r2 isn't on for the account
create table bug_files (
	bug text not null,
	n integer not null,
	type text not null,
	size integer not null,
	data blob not null,
	created_at integer not null,
	primary key (bug, n)
);

-- the device pool each reporter is in now, so a pool still sees its devices' older reports after
-- its key changes. only installs that sent a report have a row
create table reporters (
	app text not null,
	voter text not null,
	pool text,
	primary key (app, voter)
);
create index reporters_by_pool on reporters (app, pool);

-- an accepted idea's github issue, "owner/repo#123"
alter table ideas add column issue text;
