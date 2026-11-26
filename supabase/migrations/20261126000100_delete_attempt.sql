create function public.baac_delete_attempt(p_owner uuid, p_attempt uuid)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
    deleted integer;
begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_owner::text, 0));

    delete from public.baac_attempts
    where owner_id = p_owner and id = p_attempt and finished is not null;

    get diagnostics deleted = row_count;
    return jsonb_build_object('deleted', deleted);
end;
$$;

revoke all on function public.baac_delete_attempt(uuid, uuid) from public, anon, authenticated;
grant execute on function public.baac_delete_attempt(uuid, uuid) to service_role;
