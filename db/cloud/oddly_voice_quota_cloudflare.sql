insert into oddly_cloud.cloud_provider_policy values ('cloudflare',false,4,124,80000);
insert into oddly_cloud.provider_rate_policy values ('cloudflare',2,40000);
CREATE OR REPLACE FUNCTION oddly_cloud.reserve_video_request(p_job uuid, p_owner uuid, p_provider text, p_tokens bigint)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare d date; s smallint; b oddly_cloud.cloud_video_budget%rowtype;
begin
 if p_provider is null or p_provider not in ('groq','gemini','tavily','cloudflare') or p_tokens is null or p_tokens<0 then return false; end if;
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
end $function$;

create table oddly_cloud.tts_policy(singleton boolean primary key check(singleton), enabled boolean not null default false, revision bigint not null default 0);
insert into oddly_cloud.tts_policy(singleton) values(true);
create table oddly_cloud.tts_usage(job_id uuid primary key references oddly_cloud.cloud_jobs(id), draft_hash text not null, day date not null, characters integer not null check(characters between 1 and 1000));
alter table oddly_cloud.tts_policy enable row level security;
alter table oddly_cloud.tts_usage enable row level security;
revoke all on oddly_cloud.tts_policy,oddly_cloud.tts_usage from public,anon,authenticated,service_role,oddly_worker;
grant select,update(revision) on oddly_cloud.tts_policy to oddly_executor;
grant select,insert on oddly_cloud.tts_usage to oddly_executor;
create policy executor_policy on oddly_cloud.tts_policy for all to oddly_executor using(true) with check(true);
create policy executor_usage on oddly_cloud.tts_usage for all to oddly_executor using(true) with check(true);

-- A video has one full narration. Unknown transport outcomes stay charged.
create function oddly_cloud.reserve_voice(p_job uuid,p_owner uuid,p_hash text,p_digest text) returns boolean
language plpgsql security definer set search_path='' as $$
declare d date; speech text; n int; expiry timestamptz;
begin
 perform 1 from oddly_cloud.cloud_jobs where id=p_job and status='running' for update;
 if not found then return false; end if;
 select expires_at into expiry from oddly_cloud.cloud_execution_locks where job_id=p_job and owner_token=p_owner for update;
 if not found or expiry<=clock_timestamp() then return false; end if;
 perform 1 from oddly_cloud.tts_policy where singleton and enabled for update;
 if not found then return false; end if;
 select string_agg(s.item->>'narration',' ' order by s.i) into speech
 from oddly_cloud.workflow_checkpoints c join oddly_cloud.workflow_approvals a using(job_id,stage,content_hash)
 cross join lateral jsonb_array_elements(c.payload#>'{script,draft,segments}') with ordinality s(item,i)
 where c.job_id=p_job and c.stage='draft' and c.content_hash=p_hash
 and c.payload#>'{quality,candidatePassed}'='true'::jsonb
 and exists(select 1 from oddly_cloud.workflow_checkpoints e join oddly_cloud.workflow_approvals b using(job_id,stage,content_hash)
 where e.job_id=p_job and e.stage='evidence' and e.content_hash=c.payload->>'evidenceHash')
 and not exists(select 1 from oddly_cloud.workflow_checkpoints where job_id=p_job and stage='media')
 having bool_and(coalesce(jsonb_typeof(s.item->'narration')='string' and btrim(s.item->>'narration')<>'',false));
 n:=length(speech);
 if n is null or n not between 1 and 1000 or encode(sha256(convert_to(speech,'UTF8')),'hex') is distinct from p_digest then return false; end if;
 d:=(clock_timestamp() at time zone 'UTC')::date;
 if exists(select 1 from oddly_cloud.tts_usage where job_id=p_job)
 or (select coalesce(sum(characters),0) from oddly_cloud.tts_usage where day=d)+n>3000
 or (select coalesce(sum(characters),0) from oddly_cloud.tts_usage where day>=date_trunc('month',d::timestamp)::date)+n>100000
 or expiry<=clock_timestamp() then return false; end if;
 update oddly_cloud.tts_policy set revision=revision+1 where singleton;
 insert into oddly_cloud.tts_usage values(p_job,p_hash,d,n);
 return true;
end $$;
grant create on schema oddly_cloud to oddly_executor;
alter function oddly_cloud.reserve_voice(uuid,uuid,text,text) owner to oddly_executor;
revoke create on schema oddly_cloud from oddly_executor;
revoke all on function oddly_cloud.reserve_voice(uuid,uuid,text,text) from public,anon,authenticated,service_role;
grant execute on function oddly_cloud.reserve_voice(uuid,uuid,text,text) to oddly_worker;
