create schema oddly_cloud;
revoke all on schema oddly_cloud from public, anon, authenticated, service_role;
create table oddly_cloud.cloud_provider_policy(provider text primary key, enabled boolean not null default false, daily_requests integer not null check(daily_requests>0), monthly_requests integer not null check(monthly_requests>0), daily_tokens bigint not null check(daily_tokens>=0));
create table oddly_cloud.cloud_quota_usage(provider text references oddly_cloud.cloud_provider_policy(provider), day date not null, requests integer not null default 0 check(requests>=0), tokens bigint not null default 0 check(tokens>=0), primary key(provider,day));
create table oddly_cloud.cloud_jobs(id uuid primary key default gen_random_uuid(), dedupe_key text unique not null, status text not null default 'queued' check(status in ('queued','running','paused','completed','failed')), created_at timestamptz not null default now());
create table oddly_cloud.cloud_execution_locks(job_id uuid primary key references oddly_cloud.cloud_jobs(id), owner_token uuid not null, expires_at timestamptz not null);
create table oddly_cloud.cloud_job_events(id bigint generated always as identity primary key, job_id uuid not null references oddly_cloud.cloud_jobs(id), event_type text not null, created_at timestamptz not null default now());
create index on oddly_cloud.cloud_job_events(job_id);
alter table oddly_cloud.cloud_provider_policy enable row level security;
alter table oddly_cloud.cloud_quota_usage enable row level security;
alter table oddly_cloud.cloud_jobs enable row level security;
alter table oddly_cloud.cloud_execution_locks enable row level security;
alter table oddly_cloud.cloud_job_events enable row level security;
revoke all on all tables in schema oddly_cloud from public, anon, authenticated, service_role;
create function oddly_cloud.reserve_quota(p_provider text,p_tokens bigint) returns boolean language plpgsql security invoker set search_path='' as $$
declare p oddly_cloud.cloud_provider_policy%rowtype; d date := (clock_timestamp() at time zone 'UTC')::date; daily_count bigint; daily_token_count bigint; monthly_count bigint;
begin
if p_tokens is null or p_tokens<0 then return false; end if;
select * into p from oddly_cloud.cloud_provider_policy where provider=p_provider for update;
if not found or not p.enabled then return false; end if;
select coalesce(sum(requests),0),coalesce(sum(tokens),0) into daily_count,daily_token_count from oddly_cloud.cloud_quota_usage where provider=p_provider and day=d;
select coalesce(sum(requests),0) into monthly_count from oddly_cloud.cloud_quota_usage where provider=p_provider and day>=date_trunc('month',d::timestamp)::date and day<=d;
if daily_count>=p.daily_requests or monthly_count>=p.monthly_requests or p_tokens>p.daily_tokens-daily_token_count then return false; end if;
insert into oddly_cloud.cloud_quota_usage(provider,day,requests,tokens) values(p_provider,d,1,p_tokens) on conflict(provider,day) do update set requests=cloud_quota_usage.requests+1,tokens=cloud_quota_usage.tokens+excluded.tokens;
return true;
end $$;
revoke all on function oddly_cloud.reserve_quota(text,bigint) from public,anon,authenticated,service_role;