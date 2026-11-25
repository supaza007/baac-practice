create table public.baac_curriculum (
    id text primary key,
    sort_order integer not null,
    data jsonb not null
);

create table public.baac_questions (
    id text primary key,
    category text not null,
    data jsonb not null,
    enabled boolean not null
);

create table public.baac_question_contexts (
    id text primary key,
    text text not null
);

create table public.baac_attempts (
    owner_id uuid not null,
    id uuid not null,
    started bigint not null,
    deadline bigint not null,
    finished bigint,
    categories jsonb not null,
    questions jsonb not null,
    answers jsonb not null default '{}',
    flags jsonb not null default '{}',
    primary key (owner_id, id),
    check (deadline - started between 60 and 21600),
    check (finished between started and deadline)
);

create unique index baac_one_active_attempt on public.baac_attempts (owner_id)
    where finished is null;

create index baac_completed_attempts on public.baac_attempts (owner_id, finished desc)
    where finished is not null;

create table public.baac_clear_tokens (
    owner_id uuid primary key,
    token uuid not null,
    expires bigint not null,
    finished_ids uuid[] not null
);

alter table public.baac_curriculum enable row level security;
alter table public.baac_questions enable row level security;
alter table public.baac_question_contexts enable row level security;
alter table public.baac_attempts enable row level security;
alter table public.baac_clear_tokens enable row level security;

revoke all on table public.baac_curriculum, public.baac_questions, public.baac_question_contexts,
    public.baac_attempts, public.baac_clear_tokens from public, anon, authenticated;
grant select, insert, update, delete on table public.baac_curriculum, public.baac_questions,
    public.baac_question_contexts, public.baac_attempts, public.baac_clear_tokens to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('question-figures', 'question-figures', false, 5242880, array['image/png'])
on conflict (id) do update
set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

-- Owner-specific ordering applies to all operations that observe or change attempts.
-- The Edge function validates the identity and sends vetted inputs using service_role.
create function public.baac_session(
    p_owner uuid,
    p_action text,
    p_attempt uuid default null,
    p_data jsonb default '{}'
) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
    now_seconds bigint;
    active public.baac_attempts;
    position integer;
    answer jsonb;
    result jsonb;
    imported integer;
    ids uuid[];
    confirmation public.baac_clear_tokens;
begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_owner::text, 0));
    now_seconds := floor(extract(epoch from clock_timestamp()))::bigint;

    update public.baac_attempts
       set finished = deadline
     where owner_id = p_owner and finished is null and deadline <= now_seconds;

    case p_action
        when 'overview' then
            select to_jsonb(a) - 'owner_id' into result
              from public.baac_attempts a where owner_id = p_owner and finished is null;
            result := jsonb_build_object(
                'active', result,
                'history', (
                    select coalesce(jsonb_agg(
                        (to_jsonb(a) - array['owner_id', 'questions', 'answers', 'flags']) ||
                        jsonb_build_object('stats', (
                            select coalesce(jsonb_object_agg(topic, jsonb_build_object(
                                'total', total, 'answered', answered, 'correct', correct
                            )), '{}')
                            from (
                                select coalesce(q.question -> 'curriculum' ->> -1,
                                                bank.data -> 'curriculum' ->> -1,
                                                q.question ->> 'category') as topic,
                                       count(*) as total,
                                       count(a.answers -> (q.ordinality - 1)::text) as answered,
                                       count(*) filter (
                                           where a.answers -> (q.ordinality - 1)::text = q.question -> 'correct'
                                       ) as correct
                                from jsonb_array_elements(a.questions) with ordinality q(question, ordinality)
                                left join public.baac_questions bank on bank.id = q.question ->> 'id'
                                group by 1
                            ) stats
                        )) order by finished desc, id
                    ), '[]')
                    from public.baac_attempts a
                    where owner_id = p_owner and finished is not null
                )
            );
        when 'start' then
            if exists (select 1 from public.baac_attempts where owner_id = p_owner and finished is null) then
                raise exception 'มีรอบสอบค้างอยู่ กรุณากลับไปทำรอบเดิม';
            end if;
            insert into public.baac_attempts (owner_id, id, started, deadline, categories, questions)
            values (p_owner, gen_random_uuid(), now_seconds, now_seconds + (p_data ->> 'minutes')::int * 60,
                    p_data -> 'categories', p_data -> 'questions')
            returning * into active;
            result := to_jsonb(active) - 'owner_id';
        when 'backup' then
            select jsonb_build_object('version', 1, 'attempts',
                coalesce(jsonb_agg(to_jsonb(a) - 'owner_id' order by started, id), '[]'))
            into result
            from public.baac_attempts a
            where owner_id = p_owner and finished is not null;
        when 'import' then
            insert into public.baac_attempts (owner_id, id, started, deadline, finished,
                                             categories, questions, answers, flags)
            select p_owner, i.id, i.started, i.deadline, i.finished, i.categories, i.questions, i.answers, i.flags
            from jsonb_to_recordset(p_data -> 'attempts') as i(
                id uuid, started bigint, deadline bigint, finished bigint,
                categories jsonb, questions jsonb, answers jsonb, flags jsonb
            )
            on conflict (owner_id, id) do nothing;
            get diagnostics imported = row_count;
            result := jsonb_build_object('imported', imported);
        when 'clear-preview', 'clear' then
            select coalesce(array_agg(id order by id), '{}') into ids
            from public.baac_attempts
            where owner_id = p_owner and finished is not null;
            if p_action = 'clear-preview' then
                insert into public.baac_clear_tokens values (p_owner, gen_random_uuid(), now_seconds + 300, ids)
                on conflict (owner_id) do update
                   set token = excluded.token, expires = excluded.expires, finished_ids = excluded.finished_ids
                returning * into confirmation;
                result := jsonb_build_object('count', cardinality(ids), 'token', confirmation.token);
            else
                select * into confirmation from public.baac_clear_tokens where owner_id = p_owner;
                if not found or confirmation.token::text is distinct from (p_data ->> 'token')
                    or confirmation.expires <= now_seconds or confirmation.finished_ids is distinct from ids then
                    raise exception 'ประวัติเปลี่ยนแปลงหรือการยืนยันหมดอายุ กรุณาเริ่มยืนยันใหม่';
                end if;
                delete from public.baac_attempts where owner_id = p_owner and id = any(ids);
                delete from public.baac_clear_tokens where owner_id = p_owner;
                result := jsonb_build_object('deleted', cardinality(ids));
            end if;
        when 'get', 'finish', 'answer', 'flag' then
            select * into active from public.baac_attempts where owner_id = p_owner and id = p_attempt;
            if not found then
                raise exception 'ไม่พบรอบสอบ';
            end if;
            if active.finished is null and p_action <> 'get' then
                if p_action = 'finish' then
                    active.finished := now_seconds;
                else
                    position := (p_data ->> 'position')::integer;
                    answer := p_data -> 'value';
                    if position is null or position < 0 or position >= jsonb_array_length(active.questions) then
                        raise exception 'หมายเลขข้อไม่ถูกต้อง';
                    end if;
                    if p_action = 'answer' then
                        if answer = 'null'::jsonb then
                            active.answers := active.answers - position::text;
                        elsif jsonb_typeof(answer) is distinct from 'number'
                              or answer::integer < 0
                              or answer::integer >= jsonb_array_length(active.questions -> position -> 'options') then
                            raise exception 'ตัวเลือกไม่ถูกต้อง';
                        else
                            active.answers := jsonb_set(active.answers, array[position::text], answer);
                        end if;
                    else
                        if jsonb_typeof(answer) is distinct from 'boolean' then
                            raise exception 'สถานะธงไม่ถูกต้อง';
                        end if;
                        active.flags := jsonb_set(active.flags, array[position::text], answer);
                    end if;
                end if;
                update public.baac_attempts set finished = active.finished, answers = active.answers, flags = active.flags
                where owner_id = p_owner and id = p_attempt;
            end if;
            result := to_jsonb(active) - 'owner_id';
        else
            raise exception 'ไม่พบหน้าที่ต้องการ';
    end case;

    return jsonb_build_object('now', now_seconds, 'value', result);
end;
$$;

revoke all on function public.baac_session(uuid, text, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.baac_session(uuid, text, uuid, jsonb) to service_role;
