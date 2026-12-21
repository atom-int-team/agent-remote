// Account-scoped discovery through Anthropic's Models API and Pi's native provider interface.
// Pi owns credential refresh/locking and catalog publication; no credentials are cached here.
const MARKER = 'agent-remote-anthropic-v1';
const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export function mapAnthropicModels(rows, bundled) {
  return rows.map(row => {
    if (!/^claude-[a-z0-9-]+$/.test(row.id) || typeof row.display_name !== 'string' || !(row.max_input_tokens > 0) || !(row.max_tokens > 0)) throw new Error('Invalid Anthropic model metadata');
    const known = bundled.find(m => m.id === row.id);
    const thinking = row.capabilities?.thinking, effort = row.capabilities?.effort;
    const adaptiveOnly = thinking?.types?.adaptive?.supported && !thinking?.types?.enabled?.supported;
    const thinkingLevelMap = effort?.supported ? Object.fromEntries(LEVELS.map(level => [level,
      level === 'off' ? (adaptiveOnly ? null : 'off') : effort[level]?.supported ? level : null])) : known?.thinkingLevelMap;
    return { ...known, id: row.id, name: row.display_name, provider: 'anthropic', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com',
      reasoning: thinking?.supported ?? known?.reasoning ?? false,
      input: row.capabilities?.image_input?.supported ? ['text', 'image'] : ['text'],
      contextWindow: row.max_input_tokens, maxTokens: row.max_tokens,
      // The Models API does not quote prices. Keep known prices, never borrow another model's price.
      cost: known?.cost ?? {input:0,output:0,cacheRead:0,cacheWrite:0}, thinkingLevelMap,
      compat: { ...known?.compat, ...(thinking?.types?.adaptive?.supported ? {forceAdaptiveThinking:true} : {}),
        ...(adaptiveOnly ? {supportsTemperature:false} : {}) },
    };
  });
}
export function anthropicAccountProvider(base, { fetcher = fetch, now = Date.now } = {}) {
  const bundled = [...base.getModels()]; let models = bundled, checkedAt = 0;
  const status = { source: 'bundled', stale: true, detail: 'Bundled Anthropic list; refresh to check your account.' };
  const restore = entry => {
    checkedAt = entry.checkedAt ?? 0;
    const ids = new Set(entry.models.map(m => m.id));
    // Keep exact old IDs runnable for saved conversations; omit them from the picker.
    models = [...entry.models, ...bundled.filter(m => !ids.has(m.id)).map(m => ({...m, agentRemoteLegacy:true}))];
    Object.assign(status, { source:'account', stale:false, fetchedAt:checkedAt, detail:undefined });
  };
  return { ...base, agentRemoteCatalog:status, getModels:()=>models,
    async refreshModels(ctx) {
      if (ctx.stored?.etag === MARKER && (ctx.stored.checkedAt ?? 0) >= checkedAt) restore(ctx.stored);
      if (!ctx.allowNetwork || !ctx.credential || (!ctx.force && checkedAt && now()-checkedAt < 15*60*1000)) return;
      try {
        const credential = ctx.credential;
        const auth = credential.type === 'oauth' ? await base.auth.oauth.toAuth(credential) : {apiKey:credential.key};
        const headers = { 'anthropic-version':'2023-06-01', ...auth.headers };
        if (credential.type === 'oauth') {
          headers['anthropic-beta']='oauth-2025-04-20';
          if (auth.apiKey) headers.Authorization=`Bearer ${auth.apiKey}`;
        } else if (auth.apiKey) headers['x-api-key']=auth.apiKey;
        const rows=[]; let after;
        for(let page=0;page<20;page++) {
          const url=new URL('https://api.anthropic.com/v1/models');url.searchParams.set('limit','1000');if(after)url.searchParams.set('after_id',after);
          const response=await fetcher(url,{headers,signal:ctx.signal,redirect:'error'});
          if(!response.ok)throw new Error(response.status===401 ? 'Anthropic needs sign-in.' : `Anthropic model discovery failed (${response.status}).`);
          const data=await response.json();if(!Array.isArray(data.data))throw new Error('Invalid Anthropic model list');rows.push(...data.data);
          if(!data.has_more)break;
          if(!data.last_id || data.last_id===after || page===19)throw new Error('Incomplete Anthropic model list');after=data.last_id;
        }
        if(!rows.length)throw new Error('Anthropic returned no available models');
        const entry={models:mapAnthropicModels(rows,bundled),checkedAt:now(),etag:MARKER};
        await ctx.publish({persist:entry,update:()=>restore(entry)});
      } catch(error) {
        Object.assign(status,{stale:true,detail:'Anthropic discovery failed; showing the last saved list.'});throw error;
      }
    },
  };
}
