create table oddly_cloud.cloud_video_budget (
 job_id uuid primary key references oddly_cloud.cloud_jobs(id),
 production_day date not null,
 slot smallint not null check(slot between 1 and 2),
 llm_requests integer not null default 0 check(llm_requests between 0 and 25),
 search_requests integer not null default 0 check(search_requests between 0 and 15),
 unique(production_day,slot)
);
alter table oddly_cloud.cloud_video_budget enable row level security;
revoke all on oddly_cloud.cloud_video_budget from public,anon,authenticated,service_role,oddly_worker;
grant select,insert,update on oddly_cloud.cloud_video_budget to oddly_executor;
create policy executor_video_budget on oddly_cloud.cloud_video_budget for all to oddly_executor using(true) with check(true);
grant create on schema oddly_cloud to oddly_executor;
create function oddly_cloud.reserve_video_request(p_job uuid,p_owner uuid,p_provider text,p_tokens bigint) returns boolean
language plpgsql security definer set search_path='' as $$
declare d date; s smallint; b oddly_cloud.cloud_video_budget%rowtype;
begin
 if p_provider is null or p_provider not in ('groq','gemini','tavily') or p_tokens is null or p_tokens<0 then return false; end if;
 perform 1 from oddly_cloud.cloud_jobs where id=p_job and status='running' for update;
 if not found then return false; end if;
 perform 1 from oddly_cloud.cloud_execution_locks where job_id=p_job and owner_token=p_owner and expires_at>clock_timestamp() for update;
 if not found then return false; end if;
 d:=(clock_timestamp() at time zone 'Asia/Dhaka')::date;
 perform pg_advisory_xact_lock(82051, d-date '2000-01-01');
 select * into b from oddly_cloud.cloud_video_budget where job_id=p_job for update;
 if not found then
  select x into s from generate_series(1,2) x where not exists(select 1 from oddly_cloud.cloud_video_budget where production_day=d and slot=x) order by x limit 1;
  if s is null then return false; end if;
  insert into oddly_cloud.cloud_video_budget(job_id,production_day,slot) values(p_job,d,s) returning * into b;
 end if;
 if b.production_day<>d then return false; end if;
 if (p_provider='tavily' and b.search_requests>=15) or (p_provider<>'tavily' and b.llm_requests>=25) then return false; end if;
 if not oddly_cloud.reserve_quota(p_provider,p_tokens) then return false; end if;
 update oddly_cloud.cloud_video_budget set llm_requests=llm_requests+case when p_provider<>'tavily' then 1 else 0 end, search_requests=search_requests+case when p_provider='tavily' then 1 else 0 end where job_id=p_job;
 return true;
end $$;
alter function oddly_cloud.reserve_video_request(uuid,uuid,text,bigint) owner to oddly_executor;
revoke create on schema oddly_cloud from oddly_executor;
revoke all on function oddly_cloud.reserve_video_request(uuid,uuid,text,bigint) from public,anon,authenticated,service_role;
grant execute on function oddly_cloud.reserve_video_request(uuid,uuid,text,bigint) to oddly_worker;
revoke execute on function oddly_cloud.reserve_quota(text,bigint) from oddly_worker;