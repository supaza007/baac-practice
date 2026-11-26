create function public.baac_overview(p_owner uuid)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
    now_seconds bigint;
    active jsonb;
    history jsonb;
begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_owner::text, 0));
    now_seconds := floor(extract(epoch from clock_timestamp()))::bigint;

    update public.baac_attempts
       set finished = deadline
     where owner_id = p_owner and finished is null and deadline <= now_seconds;

    select to_jsonb(a) - 'owner_id' into active
    from public.baac_attempts a
    where owner_id = p_owner and finished is null;

    select coalesce(jsonb_agg(
        (to_jsonb(a) - array['owner_id', 'questions', 'answers', 'flags'])
        || jsonb_build_object('stats', summary.stats)
        || case when summary.unscored > 0 then jsonb_build_object('unscored', summary.unscored) else '{}' end
        order by a.finished desc, a.id
    ), '[]') into history
    from public.baac_attempts a
    cross join lateral (
        select coalesce(jsonb_object_agg(topic, jsonb_build_object(
                'total', total, 'answered', answered, 'correct', correct
            )) filter (where total > 0), '{}') as stats,
            coalesce(sum(unscored), 0) as unscored
        from (
            select coalesce(q.question -> 'curriculum' ->> -1,
                            bank.data -> 'curriculum' ->> -1,
                            q.question ->> 'category') as topic,
                   count(*) filter (where is_scored) as total,
                   count(*) filter (where is_scored and a.answers ? (q.ordinality - 1)::text) as answered,
                   count(*) filter (where is_scored
                       and a.answers -> (q.ordinality - 1)::text = q.question -> 'correct') as correct,
                   count(*) filter (where not is_scored) as unscored
            from jsonb_array_elements(a.questions) with ordinality q(question, ordinality)
            cross join lateral (select jsonb_typeof(q.question -> 'correct') is not distinct from 'number' as is_scored) grade
            left join public.baac_questions bank on bank.id = q.question ->> 'id'
            group by 1
        ) by_topic
    ) summary
    where a.owner_id = p_owner and a.finished is not null;

    return jsonb_build_object('now', now_seconds, 'value', jsonb_build_object('active', active, 'history', history));
end;
$$;

revoke all on function public.baac_overview(uuid) from public, anon, authenticated;
grant execute on function public.baac_overview(uuid) to service_role;
