import {createHandler} from './server.mjs';

Deno.serve(createHandler({
    projectUrl: Deno.env.get('SUPABASE_URL'),
    serviceKey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'),
    ownerId: Deno.env.get('BAAC_OWNER_ID'),
    webOrigins: Deno.env.get('BAAC_WEB_ORIGIN'),
}));
