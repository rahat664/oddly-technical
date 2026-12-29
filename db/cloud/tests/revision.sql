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
 digest:=encode(sha256(convert_to('{"a": 1}','UTF8')),'hex');
 insert into oddly_cloud.cloud_video_budget values(j,(clock_timestamp() at time zone 'Asia/Dhaka')::date-10,i,17,11);
 perform oddly_cloud.finish_job(j,j,'paused');
 insert into oddly_cloud.cloud_execution_locks values(j,o,clock_timestamp()+interval '1 minute');
 if oddly_cloud.revise_script(j,e,digest,'test') then raise exception 'active lease'; end if;
 update oddly_cloud.cloud_execution_locks set expires_at=clock_timestamp()-interval '5 minutes' where job_id=j;
 if oddly_cloud.revise_script(j,e,'wrong','test') or not oddly_cloud.revise_script(j,e,digest,'test') then raise exception 'revision'; end if;
 if oddly_cloud.revise_script(j,e,digest,'test') or exists(select 1 from oddly_cloud.draft_parts where job_id=j and archived_revision is null)
 or not exists(select 1 from oddly_cloud.draft_history where job_id=j and parts->'script'='{"a":1}'::jsonb and parts?'review')
 or not exists(select 1 from oddly_cloud.cloud_video_budget where job_id=j and llm_requests=17 and search_requests=11)
 then raise exception 'archive'; end if;
 end loop;
end $$;
select count(*) from oddly_cloud.draft_history;
rollback;