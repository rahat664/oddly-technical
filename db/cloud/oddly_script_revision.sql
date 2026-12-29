create table oddly_cloud.draft_history(
 revision bigint generated always as identity primary key,
 job_id uuid not null references oddly_cloud.cloud_jobs(id),
 evidence_hash text not null, parts jsonb not null, budget jsonb not null,
 reason text not null, archived_at timestamptz not null default clock_timestamp()
);
alter table oddly_cloud.draft_history enable row level security;
revoke all on oddly_cloud.draft_history from public,anon,authenticated,service_role,oddly_worker,oddly_executor;

alter table oddly_cloud.draft_parts add column archived_revision bigint references oddly_cloud.draft_history(revision);
create unique index draft_active_part on oddly_cloud.draft_parts(job_id,evidence_hash,part) where archived_revision is null;
alter table oddly_cloud.draft_parts drop constraint draft_parts_pkey;
alter policy executor_parts on oddly_cloud.draft_parts using(archived_revision is null) with check(archived_revision is null);
-- Operator-only revision before draft approval. Preserve lifetime request counters.
create function oddly_cloud.revise_script(j uuid,h text,expected text,reason_text text)
returns boolean language plpgsql security invoker set search_path='' as $$
declare b oddly_cloud.cloud_video_budget%rowtype; d date; s smallint; snapshot jsonb; rev bigint;
begin
 perform 1 from oddly_cloud.cloud_jobs where id=j and status='paused' for update;
 if not found or nullif(trim(reason_text),'') is null
 or exists(select 1 from oddly_cloud.cloud_execution_locks where job_id=j)
 or exists(select 1 from oddly_cloud.workflow_checkpoints where job_id=j and stage<>'evidence')
 or not exists(select 1 from oddly_cloud.workflow_checkpoints join oddly_cloud.workflow_approvals using(job_id,stage,content_hash) where job_id=j and stage='evidence' and content_hash=h)
 then return false; end if;
 select jsonb_object_agg(part,payload) into snapshot from oddly_cloud.draft_parts where job_id=j and evidence_hash=h and archived_revision is null;
 if snapshot->'script' is null or encode(sha256(convert_to((snapshot->'script')::text,'UTF8')),'hex') is distinct from expected then return false; end if;
 d:=(clock_timestamp() at time zone 'Asia/Dhaka')::date;
 perform pg_advisory_xact_lock(82051,d-date '2000-01-01');
 select * into b from oddly_cloud.cloud_video_budget where job_id=j for update;
 if not found or b.production_day>d or b.llm_requests>=25 then return false; end if;
 if b.production_day<d then
   select x into s from generate_series(1,2) x where not exists(select 1 from oddly_cloud.cloud_video_budget where production_day=d and slot=x) order by x limit 1;
   if s is null then return false; end if;
   update oddly_cloud.cloud_video_budget set production_day=d,slot=s where job_id=j;
 end if;
 insert into oddly_cloud.draft_history(job_id,evidence_hash,parts,budget,reason) values(j,h,snapshot,to_jsonb(b),reason_text) returning revision into rev;
 update oddly_cloud.draft_parts set archived_revision=rev where job_id=j and evidence_hash=h and archived_revision is null;
 update oddly_cloud.cloud_jobs set status='queued' where id=j;
 return true;
end $$;
revoke all on function oddly_cloud.revise_script(uuid,text,text,text) from public,anon,authenticated,service_role,oddly_worker,oddly_executor;
