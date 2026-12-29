begin;
do $$
declare j uuid; o uuid:=gen_random_uuid(); e text; h text; t text; digest text;
begin
 for i in 1..2 loop
 j:=gen_random_uuid();
 insert into oddly_cloud.cloud_jobs(id,dedupe_key,status) values(j,j::text,'running');
 insert into oddly_cloud.cloud_execution_locks values(j,o,clock_timestamp()+interval '5 minutes');
 e:=oddly_cloud.save_checkpoint(j,o,'evidence','{}');
 insert into oddly_cloud.workflow_approvals(job_id,stage,content_hash) values(j,'evidence',e);
 if oddly_cloud.draft_part(j,gen_random_uuid(),e,'script',null) is not null
 or oddly_cloud.draft_part(j,o,'bad','script',null) is not null
 or oddly_cloud.draft_part(j,o,e,'review','{}') is not null then raise exception 'gate'; end if;
 if oddly_cloud.draft_part(j,o,e,'script','{"a":1}') is distinct from '{"a":1}'::jsonb then raise exception 'save'; end if;
 if oddly_cloud.draft_part(j,o,e,'script','{}') is not null then raise exception 'overwrite'; end if;
 update oddly_cloud.cloud_execution_locks set owner_token=j where job_id=j;
 if oddly_cloud.draft_part(j,j,e,'script',null) is distinct from '{"a":1}'::jsonb then raise exception 'resume'; end if;
 perform oddly_cloud.draft_part(j,j,e,'review',jsonb_build_object('candidatePassed',i=2));
 if (oddly_cloud.draft_part(j,j,e,'visuals','{}') is not null)<>(i=2) then raise exception 'review'; end if;
 end loop;
end $$;
select count(*) from oddly_cloud.draft_parts;
rollback;