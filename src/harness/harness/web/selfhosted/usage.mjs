// Successful provider responses, including connection tests and retry attempts.
// Store counters only. No prompts, responses, URLs or credentials.
const valid = n => Number.isSafeInteger(n) && n >= 0 && n < 1e12;
const day = time => new Date(time + 8 * 3600000).toISOString().slice(0,10);

export function tokenCounts(provider, body) {
  const u = body?.usage ?? body?.usageMetadata ?? {};
  let input = u.prompt_tokens ?? u.input_tokens ?? u.promptTokenCount;
  let output = u.completion_tokens ?? u.output_tokens ?? u.candidatesTokenCount;
  const total = u.total_tokens ?? u.totalTokenCount;
  if (provider === 'anthropic' && valid(input)) {
    for (const n of [u.cache_read_input_tokens,u.cache_creation_input_tokens]) if (valid(n)) input += n;
  }
  if (provider === 'gemini' && valid(output) && valid(u.thoughtsTokenCount)) output += u.thoughtsTokenCount;
  const known = valid(input) && valid(output);
  return {input:valid(input)?input:0,output:valid(output)?output:0,
    total:valid(total)?total:known?input+output:0,missing:!known && !valid(total)?1:0,
    partial:!known && valid(total)?1:0};
}

export function createUsage(db, now=Date.now) {
  return {
    record(userId, provider, model, body) {
      const c=tokenCounts(provider,body);
      db.run(`INSERT INTO ai_usage(user_id,day,provider,model,calls,input,output,total,missing,partial)
        VALUES(?,?,?,?,1,?,?,?,?,?) ON CONFLICT(user_id,day,provider,model) DO UPDATE SET
        calls=calls+1,input=input+excluded.input,output=output+excluded.output,
        total=total+excluded.total, missing=missing+excluded.missing, partial=partial+excluded.partial`,
        [userId,day(now()),provider,model,c.input,c.output,c.total,c.missing,c.partial]);
    },
    summary(userId, range) {
      const since=range==='all'?'':day(now()-(range==='30'?29:range==='7'?6:0)*86400000);
      const items=db.all(`SELECT provider,model,SUM(calls) AS calls,SUM(input) AS input,SUM(output) AS output,
        SUM(total) AS total,SUM(missing) AS missing,SUM(partial) AS partial
        FROM ai_usage WHERE user_id=? AND day>=? GROUP BY provider,model ORDER BY total DESC,model`,[userId,since]);
      return {range,items};
    }
  };
}
