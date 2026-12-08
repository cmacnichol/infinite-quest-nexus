import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from '../../packages/database/src/pool.js';
import { migrateDatabase } from '../../packages/database/src/migrate.js';
import { createPostgresCampaignCastRepository } from '../../packages/database/src/campaign-cast-repository.js';
import { createCastDiscoveryJobRepository, enqueueCastDiscoveryWithClient } from '../../packages/database/src/campaign-cast-job-repository.js';
import { deriveTextExecutionPlan, textExecutionRouteBasisHash } from '../../packages/contracts/src/text-execution-plan.js';
import { buildCastDiscoverySource } from '../../packages/domain/src/campaign-cast-discovery.js';
import { CAST_DISCOVERY_SYSTEM_PROMPT } from '../../packages/contracts/src/prompt-library.js';
import { insertHeldDetailsWithClient } from '../../packages/database/src/campaign-cast-profile-proposal-split.js';
import type { CastCandidateList } from '../../packages/contracts/src/campaign-cast-discovery.js';

describe('cast review decisions', () => {
  let pool: DatabasePool, ownerUserId: string;
  beforeAll(async () => { pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8); await migrateDatabase(pool, resolve('database/migrations')); ownerUserId = await initialOwnerId(pool); }, 60000);
  afterAll(async () => { await pool?.end(); });
  it('lists dismissals in a read-only transaction without initializing a new cast', async () => {
    const worldId = randomUUID(), versionId = randomUUID(), campaignId = randomUUID();
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Read only')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,'{}')", [versionId, worldId, ownerUserId]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number) VALUES($1,$2,$3,'Read only',0)", [campaignId, ownerUserId, versionId]);
    const client = await pool.connect();
    try {
      await client.query('SET default_transaction_read_only = on');
      const readPool = { connect: async () => ({ query: client.query.bind(client), release() {} }) } as unknown as DatabasePool;
      const repo = createPostgresCampaignCastRepository(readPool, { editingEnabled: false });
      expect(await repo.dismissedReview({ ownerUserId, campaignId }, {})).toMatchObject({ revision: 0, reviewRevision: 0, boundary: { turnNumber: 0, timelineRevision: 0 }, decisions: [] });
      await expect(repo.dismissedReview({ ownerUserId: randomUUID(), campaignId }, {})).rejects.toMatchObject({ code: 'cast_not_found' });
    } finally { await client.query('RESET default_transaction_read_only'); client.release(); }
    expect((await pool.query('SELECT 1 FROM campaign_cast_state WHERE campaign_id=$1', [campaignId])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM campaign_cast_characters WHERE campaign_id=$1', [campaignId])).rowCount).toBe(0);
  });
  it('bounds dismissal page queries as active history grows', async () => {
    const worldId = randomUUID(), versionId = randomUUID(), campaignId = randomUUID(), turnId = randomUUID(), id = randomUUID();
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Scale')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,'{}')", [versionId, worldId, ownerUserId]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number) VALUES($1,$2,$3,'Scale',1)", [campaignId, ownerUserId, versionId]);
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,'Mara arrives.')", [turnId, ownerUserId, campaignId]);
    const scope = { ownerUserId, campaignId }, repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const cast = await repo.initialize(scope);
    const source = buildCastDiscoverySource({ scope, turnId, turnNumber: 1, timelineRevision: 0, narrationRevision: 0, narration: 'Mara arrives.' });
    const proposal = { localKey: 'mara', name: 'Mara', aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: 'p1', quote: 'Mara arrives.' }], observations: [] };
    await pool.query("INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,chunk_ordinal,local_key,source,proposal,reason) VALUES($1,$2,$3,0,'mara',$4,$5,'identity_needs_review')", [id, ownerUserId, campaignId, JSON.stringify(source), JSON.stringify(proposal)]);
    await repo.reviewDecision(scope, id, { action: 'dismiss_identity', expectedCastRevision: cast.revision, expectedBoundary: cast.boundary, expectedReviewRevision: 0, sourceHash: source.sourceHash, idempotencyKey: 'first' });
    const client = await pool.connect();
    let count = 0;
    const counted = { connect: async () => ({ query: async (...args: any[]) => {
      count++; return (client.query as any)(...args);
    }, release() {} }) } as unknown as DatabasePool;
    const measured = createPostgresCampaignCastRepository(counted, { editingEnabled: true });
    try {
      await measured.dismissedReview(scope, { limit: 25 }); const small = count;
      await pool.query(`INSERT INTO campaign_cast_review_decisions(id,campaign_id,owner_user_id,candidate_id,turn_id,narration_revision,timeline_revision,source_hash,source,target_kind,observation_index,target_payload,target_fingerprint,action,restores_decision_id,revision,request_hash,idempotency_key,result_receipt)
        SELECT gen_random_uuid(),campaign_id,owner_user_id,candidate_id,turn_id,narration_revision,timeline_revision,source_hash,source,target_kind,observation_index,target_payload,target_fingerprint,action,NULL,n+1,request_hash,'scale-'||n,result_receipt FROM campaign_cast_review_decisions CROSS JOIN generate_series(1,100) n WHERE campaign_id=$1`, [campaignId]);
      const invalidId = randomUUID(), otherId = randomUUID();
      await pool.query(`INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,chunk_ordinal,local_key,source,proposal,reason,resolution_receipt)
        SELECT $2,owner_user_id,campaign_id,0,'invalid',jsonb_set(source,'{sourceHash}',to_jsonb(repeat('0',64))),proposal,reason,NULL FROM campaign_cast_discovery_candidates WHERE id=$1`, [id, invalidId]);
      await pool.query(`INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,chunk_ordinal,local_key,source,proposal,reason,resolution_receipt)
        SELECT $2,owner_user_id,campaign_id,0,'other',source,jsonb_set(proposal,'{name}',to_jsonb('Other'::text)),reason,'{"result":{"pendingObservations":[]}}'::jsonb FROM campaign_cast_discovery_candidates WHERE id=$1`, [id, otherId]);
      await pool.query(`INSERT INTO campaign_cast_review_decisions(id,campaign_id,owner_user_id,candidate_id,turn_id,narration_revision,timeline_revision,source_hash,source,target_kind,observation_index,target_payload,target_fingerprint,action,restores_decision_id,revision,request_hash,idempotency_key,result_receipt)
        SELECT '00000000-0000-4000-8000-000000000001',campaign_id,owner_user_id,$2,turn_id,narration_revision,timeline_revision,source_hash,source,target_kind,observation_index,target_payload,target_fingerprint,action,NULL,102,request_hash,'invalid',result_receipt FROM campaign_cast_review_decisions WHERE candidate_id=$1 LIMIT 1`, [id, invalidId]);
      count = 0; const startedAt = performance.now(); const first = await measured.dismissedReview(scope, { limit: 25 }); const elapsed = performance.now() - startedAt; const large = count;
      count = 0; const second = await measured.dismissedReview(scope, { limit: 25, cursor: first.nextCursor! });
      expect(first.decisions).toHaveLength(25); expect(second.decisions).toHaveLength(25);
      expect([...first.decisions, ...second.decisions].every(item => item.candidateId !== invalidId && item.canRestore)).toBe(true);
      expect(new Set([...first.decisions, ...second.decisions].map(item => item.decisionId)).size).toBe(50);
      process.stderr.write(`dismissed synthetic small=${small} page1=${large} page2=${count} page1_ms=${elapsed.toFixed(1)}\n`);
      expect(large).toBeLessThanOrEqual(small + 5); expect(count).toBeLessThanOrEqual(small + 5);
      const addPending = (from: number, to: number) => pool.query(`INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,chunk_ordinal,local_key,source,proposal,reason)
        SELECT gen_random_uuid(),owner_user_id,campaign_id,0,'pending-'||n,source,jsonb_set(proposal,'{name}',to_jsonb('Other '||n)),reason
        FROM campaign_cast_discovery_candidates CROSS JOIN generate_series($2::int,$3::int) n WHERE id=$1`, [id, from, to]);
      await addPending(1, 1); count = 0; await measured.candidates(scope, { view: 'review', limit: 25 }); const onePending = count;
      await addPending(2, 100); count = 0;
      const pending = await measured.candidates(scope, { view: 'review', limit: 25 });
      expect(pending.candidates).toHaveLength(25); expect(pending.nextCursor).not.toBeNull();
      expect(pending.counts).toEqual({ identities: 100, details: 0 });
      expect(count).toBe(onePending);
    } finally { client.release(); }
  });
  it('fences stale resolved detail writes after same-source legacy or journal dismissal', async () => {
    const worldId = randomUUID(), versionId = randomUUID(), campaignId = randomUUID(), turnId = randomUUID();
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Fence')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,'{}')", [versionId, worldId, ownerUserId]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number) VALUES($1,$2,$3,'Fence',1)", [campaignId, ownerUserId, versionId]);
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,'Mara has blue eyes.')", [turnId, ownerUserId, campaignId]);
    const scope = { ownerUserId, campaignId }, repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const initial = await repo.initialize(scope);
    const created = await repo.create(scope, { expectedCastRevision: initial.revision, expectedBoundary: initial.boundary, idempotencyKey: 'create', name: 'Mara', aliases: [], profile: {} });
    const source = buildCastDiscoverySource({ scope, turnId, turnNumber: 1, timelineRevision: 0, narrationRevision: 0, narration: 'Mara has blue eyes.' });
    const proposal = { localKey: 'mara', name: 'Mara', aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: 'p1', quote: 'Mara has blue eyes.' }], observations: [{ field: 'appearance.description', value: 'blue eyes', mode: 'fact', speakerCharacterId: null, paragraphId: 'p1', quote: 'Mara has blue eyes.' }] };
    const original = randomUUID(), duplicate = randomUUID(), different = randomUUID();
    for (const [id, name, resolved] of [[original, 'Mara', false], [duplicate, 'Mara', true], [different, 'Other', true]] as const) {
      const receipt = resolved ? { result: { ...created, candidateId: id, observationIds: [], pendingObservations: [{ index: 0, reason: 'claim_not_fact' }] } } : null;
      await pool.query("INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,chunk_ordinal,local_key,source,proposal,reason,resolution_receipt) VALUES($1,$2,$3,0,$4,$5,$6,'identity_needs_review',$7)", [id, ownerUserId, campaignId, id, JSON.stringify(source), JSON.stringify({ ...proposal, localKey: id, name }), receipt && JSON.stringify(receipt)]);
    }
    const write = { action: 'confirm' as const, expectedCastRevision: created.revision, expectedBoundary: created.boundary, expectedCharacterRevision: created.character.revision, sourceHash: source.sourceHash, observationIndex: 0, idempotencyKey: 'stale-confirm' };
    const before = await repo.current(scope);
    await pool.query("UPDATE campaign_cast_discovery_candidates SET detail_decisions=$2 WHERE id=$1", [original, JSON.stringify([{ observationIndex: 0, result: { disposition: 'dismiss' } }])]);
    for (const action of ['confirm', 'accept'] as const) await expect(repo.resolveDetail!(scope, duplicate, { ...write, action, idempotencyKey: `legacy-${action}` })).rejects.toMatchObject({ code: 'cast_invalid_request' });
    expect(await repo.current(scope)).toEqual(before);
    await pool.query("UPDATE campaign_cast_discovery_candidates SET detail_decisions='[]' WHERE id=$1", [original]);
    await repo.reviewDecision(scope, original, { action: 'dismiss_detail', observationIndex: 0, expectedCastRevision: created.revision, expectedBoundary: created.boundary, expectedReviewRevision: 0, sourceHash: source.sourceHash, idempotencyKey: 'journal-dismiss' });
    for (const action of ['confirm', 'accept'] as const) await expect(repo.resolveDetail!(scope, duplicate, { ...write, action, idempotencyKey: `journal-${action}` })).rejects.toMatchObject({ code: 'cast_invalid_request' });
    expect(await repo.current(scope)).toEqual(before);
    const result = await repo.resolveDetail!(scope, different, { ...write, idempotencyKey: 'different-confirm' });
    expect(result.disposition).toBe('confirm');
  });
  it('dismiss_identity_without_creating_cast', async () => {
    const worldId = randomUUID(), versionId = randomUUID(), campaignId = randomUUID(), turnId = randomUUID(), providerProfileId = randomUUID();
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Review')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,'{}')", [versionId, worldId, ownerUserId]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number) VALUES($1,$2,$3,'Review',1)", [campaignId, ownerUserId, versionId]);
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,'Mara has blue eyes.')", [turnId, ownerUserId, campaignId]);
    const scope = { ownerUserId, campaignId }, repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    await repo.initialize(scope);
    const basis = { version: 2 as const, selection: { kind: 'model' as const, modelId: 'fixture' }, preset: null,
      candidates: [{ modelId: 'fixture', providerPolicy: {}, contextWindowTokens: 8000, maxOutputTokens: 2000 }], presetSystemPrompt: '', parameters: {}, endpointReference: 'fixture-endpoint', credentialReference: providerProfileId, profileRevision: 'fixture', authorityRevision: 'fixture', requestTimeoutMs: 30000, protocolVersion: 'cast-discovery-v1', routeBasisHash: '0'.repeat(64) };
    const execution = { providerProfileId, plan: deriveTextExecutionPlan({ ...basis, routeBasisHash: textExecutionRouteBasisHash(basis) }, CAST_DISCOVERY_SYSTEM_PROMPT) };
    await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope, turnId, execution, enabled: true }));
    const job = (await createCastDiscoveryJobRepository(pool, () => true).claim('review-test'))!;
    const id = randomUUID(), proposal = { localKey: 'mara', name: 'Mara', aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: 'p1', quote: 'Mara has blue eyes.' }], observations: [{ field: 'appearance.description', value: 'blue eyes', mode: 'fact', speakerCharacterId: null, paragraphId: 'p1', quote: 'Mara has blue eyes.' }] };
    await pool.query("INSERT INTO campaign_cast_discovery_candidates (id,owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason) VALUES($1,$2,$3,$4,0,'mara',$5,$6,'identity_needs_review')", [id, ownerUserId, campaignId, job.id, JSON.stringify(job.source), JSON.stringify(proposal)]);
    const before = await repo.candidates(scope, { view: 'review' });
    const request = { action: 'dismiss_identity' as const, expectedCastRevision: before.revision, expectedBoundary: before.boundary, sourceHash: job.source.sourceHash, expectedReviewRevision: 0, idempotencyKey: 'dismiss-mara' };
    const result = await repo.reviewDecision(scope, id, request);
    expect(result.disposition).toBe('dismiss_identity');
    expect((await repo.candidates(scope, { view: 'review' })).candidates).toHaveLength(0);
    expect((await repo.current(scope)).characters).toHaveLength(1);
    expect(await repo.reviewDecision(scope, id, request)).toEqual(result);
    await expect(repo.reviewDecision(scope, id, { ...request, action: 'dismiss_detail', observationIndex: 0 })).rejects.toMatchObject({ code: 'cast_idempotency_conflict' });
    const duplicate = randomUUID(), another = randomUUID();
    await pool.query("INSERT INTO campaign_cast_discovery_candidates (id,owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason) VALUES($1,$2,$3,$4,0,$5,$6,$7,'identity_needs_review')", [duplicate, ownerUserId, campaignId, job.id, 'duplicate', JSON.stringify(job.source), JSON.stringify({ ...proposal, localKey: 'duplicate' })]);
    const otherProposal = { ...proposal, localKey: 'other', name: 'Other' };
    await pool.query("INSERT INTO campaign_cast_discovery_candidates (id,owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason) VALUES($1,$2,$3,$4,0,$5,$6,$7,'identity_needs_review')", [another, ownerUserId, campaignId, job.id, 'other', JSON.stringify(job.source), JSON.stringify(otherProposal)]);
    expect((await repo.candidates(scope, { view: 'review', limit: 1 })).candidates.map(x => x.id)).toEqual([another]);
    expect((await repo.workspaceRead!(scope)).status.counts.identities).toBe(1);
    const dismissed = await repo.dismissedReview(scope, {});
    expect(dismissed.decisions.map(x => x.decisionId)).toEqual([result.decisionId]);
    await expect(repo.reviewDecision(scope, another, { ...request, idempotencyKey: 'stale' })).rejects.toMatchObject({ code: 'cast_revision_conflict' });
    await expect(repo.reviewDecision({ ...scope, campaignId: randomUUID() }, id, { ...request, idempotencyKey: 'foreign' })).rejects.toMatchObject({ code: 'cast_not_found' });
    const restore = await repo.reviewDecision(scope, id, { action: 'restore', decisionId: result.decisionId, expectedCastRevision: before.revision, expectedBoundary: before.boundary, sourceHash: job.source.sourceHash, expectedReviewRevision: 1, idempotencyKey: 'restore' });
    expect(restore.reviewRevision).toBe(2);
    const page = await repo.candidates(scope, { view: 'review', limit: 1 });
    expect(page.candidates).toHaveLength(1);
    expect(page.nextCursor).not.toBeNull();
    expect((await repo.candidates(scope, { view: 'review', limit: 50 })).candidates).toHaveLength(3);
    await pool.query("UPDATE campaign_cast_discovery_candidates SET detail_decisions=$2 WHERE id=$1", [id, JSON.stringify([{ observationIndex: 0, result: { disposition: 'dismiss' } }])]);
    const legacyVisible = (await repo.candidates(scope, { view: 'review' })).candidates;
    expect(legacyVisible.find(x => x.id === duplicate)?.reviewDetails).toEqual([]);
    expect(legacyVisible.find(x => x.id === another)?.reviewDetails).toHaveLength(1);
    await pool.query("UPDATE campaign_cast_discovery_candidates SET detail_decisions='[]' WHERE id=$1", [id]);
    const detail = await repo.reviewDecision(scope, id, { ...request, action: 'dismiss_detail', observationIndex: 0, expectedReviewRevision: 2, idempotencyKey: 'detail' });
    const visible = (await repo.candidates(scope, { view: 'review' })).candidates;
    expect(visible.find(x => x.id === id)?.reviewDetails).toEqual([]);
    expect(visible.find(x => x.id === duplicate)?.reviewDetails).toEqual([]);
    expect(visible.find(x => x.id === another)?.reviewDetails).toHaveLength(1);
    expect((await repo.dismissedReview(scope, {})).decisions[0]?.canRestore).toBe(true);
    const identity = await repo.reviewDecision(scope, id, { ...request, expectedReviewRevision: 3, idempotencyKey: 'dismiss-parent' });
    const dismissedFirst = await repo.dismissedReview(scope, { limit: 1 });
    expect(dismissedFirst.nextCursor).not.toBeNull();
    const dismissedSecond = await repo.dismissedReview(scope, { limit: 1, cursor: dismissedFirst.nextCursor! });
    expect(new Set([...dismissedFirst.decisions, ...dismissedSecond.decisions].map(item => item.decisionId))).toEqual(new Set([detail.decisionId, identity.decisionId]));
    expect(dismissedSecond.nextCursor).toBeNull();
    await repo.reviewDecision(scope, id, { action: 'restore', decisionId: identity.decisionId, expectedCastRevision: before.revision, expectedBoundary: before.boundary, sourceHash: job.source.sourceHash, expectedReviewRevision: 4, idempotencyKey: 'restore-parent' });
    expect((await repo.candidates(scope, { view: 'review' })).candidates.find(x => x.id === id)?.reviewDetails).toEqual([]);
    await pool.query("UPDATE campaign_cast_discovery_candidates SET resolution_receipt=$2 WHERE id=$1", [duplicate, JSON.stringify({ result: { pendingObservations: [] } })]);
    expect((await repo.dismissedReview(scope, {})).decisions[0]?.canRestore).toBe(false);
    await expect(repo.reviewDecision(scope, id, { action: 'restore', decisionId: detail.decisionId, expectedCastRevision: before.revision, expectedBoundary: before.boundary, sourceHash: job.source.sourceHash, expectedReviewRevision: 5, idempotencyKey: 'accepted-restore' })).rejects.toMatchObject({ code: 'cast_invalid_request' });
    await pool.query("UPDATE campaign_cast_discovery_candidates SET resolution_receipt=NULL WHERE id=$1", [duplicate]);
    await repo.reviewDecision(scope, id, { action: 'restore', decisionId: detail.decisionId, expectedCastRevision: before.revision, expectedBoundary: before.boundary, sourceHash: job.source.sourceHash, expectedReviewRevision: 5, idempotencyKey: 'restore-detail' });
    expect((await repo.candidates(scope, { view: 'review' })).candidates.find(x => x.id === duplicate)?.reviewDetails).toHaveLength(1);
    const lockedRequest = { ...request, expectedReviewRevision: 6, idempotencyKey: 'locked' };
    const disabled = createPostgresCampaignCastRepository(pool, { editingEnabled: false });
    await expect(disabled.reviewDecision(scope, id, lockedRequest)).rejects.toMatchObject({ code: 'cast_editing_disabled' });
    expect((await disabled.dismissedReview(scope, {})).reviewRevision).toBe(6);
    await pool.query("INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,base_url) VALUES($1,$2,'test','openrouter','https://fixture.invalid')", [providerProfileId, ownerUserId]);
    const generation = (await pool.query("INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status) VALUES($1,$2,$3,$4,2,'Continue','queued') RETURNING id", [ownerUserId, campaignId, providerProfileId, randomUUID()])).rows[0];
    await expect(repo.reviewDecision(scope, id, lockedRequest)).rejects.toMatchObject({ code: 'cast_generation_active' });
    await pool.query("UPDATE generation_jobs SET status='failed' WHERE id=$1", [generation.id]);
    const race = await Promise.allSettled([repo.reviewDecision(scope, id, { ...lockedRequest, idempotencyKey: 'race-a' }), repo.reviewDecision(scope, another, { ...lockedRequest, idempotencyKey: 'race-b' })]);
    expect(race.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect(race.filter(x => x.status === 'rejected')).toHaveLength(1);
    const raced = race.find(x => x.status === 'fulfilled');
    expect(raced?.status === 'fulfilled' && raced.value.reviewRevision).toBe(7);
    await pool.query("UPDATE turns SET narration='Mara has green eyes.' WHERE id=$1", [turnId]);
    const newSource = buildCastDiscoverySource({ scope, turnId, turnNumber: 1, timelineRevision: before.boundary.timelineRevision, narrationRevision: 0, narration: 'Mara has green eyes.' });
    const newId = randomUUID(), changed = { ...proposal, localKey: 'changed', identityEvidence: [{ paragraphId: 'p1', quote: 'Mara has green eyes.' }], observations: [{ ...proposal.observations[0], value: 'green eyes', quote: 'Mara has green eyes.' }] };
    await pool.query("INSERT INTO campaign_cast_discovery_candidates (id,owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason) VALUES($1,$2,$3,$4,0,$5,$6,$7,'identity_needs_review')", [newId, ownerUserId, campaignId, job.id, 'changed', JSON.stringify(newSource), JSON.stringify(changed)]);
    expect((await repo.candidates(scope, { view: 'review' })).candidates.map(x => x.id)).toEqual([newId]);
    expect((await repo.dismissedReview(scope, {})).decisions).toEqual([]);
    await expect(repo.reviewDecision(scope, id, { ...lockedRequest, expectedReviewRevision: 7, idempotencyKey: 'old-source' })).rejects.toMatchObject({ code: 'cast_revision_conflict' });

  });

  it.each(['create', 'attach'] as const)('keeps a dismissed original detail pending through %s and restore', async action => {
    const worldId = randomUUID(), versionId = randomUUID(), campaignId = randomUUID(), turnId = randomUUID(), id = randomUUID();
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Review')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,'{}')", [versionId, worldId, ownerUserId]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number) VALUES($1,$2,$3,'Review',1)", [campaignId, ownerUserId, versionId]);
    const narration = 'Mara has blue eyes and red hair.';
    await pool.query('INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,$4)', [turnId, ownerUserId, campaignId, narration]);
    const scope = { ownerUserId, campaignId }, repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const started = await repo.initialize(scope);
    const target = action === 'attach' ? await repo.create(scope, { expectedCastRevision: started.revision, expectedBoundary: started.boundary, idempotencyKey: 'target', name: 'Mara', aliases: [], profile: {} }) : null;
    const initial = target ?? started;
    const source = buildCastDiscoverySource({ scope, turnId, turnNumber: 1, timelineRevision: 0, narrationRevision: 0, narration });
    const proposal = { localKey: 'mara', name: 'Mara', aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: 'p1', quote: narration }], observations: [
      { field: 'appearance.description', value: 'blue eyes', mode: 'fact', speakerCharacterId: null, paragraphId: 'p1', quote: narration },
      { field: 'appearance.description', value: 'red hair', mode: 'fact', speakerCharacterId: null, paragraphId: 'p1', quote: narration }
    ] };
    await pool.query("INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,chunk_ordinal,local_key,source,proposal,reason) VALUES($1,$2,$3,0,'mara',$4,$5,'identity_needs_review')", [id, ownerUserId, campaignId, JSON.stringify(source), JSON.stringify(proposal)]);
    const dismissed = await repo.reviewDecision(scope, id, { action: 'dismiss_detail', observationIndex: 0, expectedCastRevision: initial.revision, expectedBoundary: initial.boundary, expectedReviewRevision: 0, sourceHash: source.sourceHash, idempotencyKey: 'dismiss' });
    const resolution = action === 'attach' ? { action, characterId: target!.character.id } : { action };
    await expect(repo.resolveCandidate!(scope, id, { ...resolution, expectedCastRevision: initial.revision, expectedBoundary: initial.boundary, expectedReviewRevision: 0, idempotencyKey: 'stale' })).rejects.toMatchObject({ code: 'cast_revision_conflict' });
    const result = await repo.resolveCandidate!(scope, id, { ...resolution, expectedCastRevision: initial.revision, expectedBoundary: initial.boundary, expectedReviewRevision: 1, idempotencyKey: 'resolve' });
    expect(result.observationIds).toHaveLength(0);
    expect(result.pendingObservations?.map(x => x.index)).toContain(0);
    const rescannedId = randomUUID(), otherId = randomUUID();
    for (const [candidateId, candidate] of [[rescannedId, { ...proposal, localKey: 'rescan', existingCharacterId: result.character.id }],
      [otherId, { ...proposal, localKey: 'other', name: 'Other', existingCharacterId: randomUUID() }]] as const) {
      await pool.query("INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,chunk_ordinal,local_key,source,proposal,reason) VALUES($1,$2,$3,0,$4,$5,$6,'identity_needs_review')", [candidateId, ownerUserId, campaignId, candidate.localKey, JSON.stringify(source), JSON.stringify(candidate)]);
    }
    const visible = await repo.candidates(scope, { view: 'review' });
    expect(visible.candidates.find(x => x.id === rescannedId)?.reviewDetails?.map(x => x.observationIndex)).not.toContain(0);
    expect(visible.candidates.find(x => x.id === otherId)?.reviewDetails?.map(x => x.observationIndex)).toContain(0);
    await repo.reviewDecision(scope, id, { action: 'restore', decisionId: dismissed.decisionId, expectedCastRevision: result.revision, expectedBoundary: result.boundary, expectedReviewRevision: 1, sourceHash: source.sourceHash, idempotencyKey: 'restore' });
    const restoredDetail = (await repo.candidates(scope, { view: 'review' })).candidates.find(x => x.id === id)?.details?.find(x => x.observationIndex === 0);
    expect(restoredDetail?.allowedActions).toContain('accept');
    const legacyRequest = { action: 'dismiss' as const, expectedCastRevision: result.revision, expectedBoundary: result.boundary, expectedCharacterRevision: result.character.revision, sourceHash: source.sourceHash, observationIndex: 0, idempotencyKey: 'legacy-dismiss' };
    const legacy = await repo.resolveDetail!(scope, id, legacyRequest);
    expect(legacy.disposition).toBe('dismiss');
    expect(await repo.resolveDetail!(scope, id, legacyRequest)).toEqual(legacy);
    const equivalent = { action: 'dismiss_detail' as const, observationIndex: 0, expectedCastRevision: result.revision, expectedBoundary: result.boundary,
      expectedReviewRevision: 2, sourceHash: source.sourceHash, idempotencyKey: legacyRequest.idempotencyKey };
    expect(await repo.reviewDecision(scope, id, equivalent)).toMatchObject({ candidateId: id, disposition: 'dismiss_detail', reviewRevision: 3 });
    await expect(repo.reviewDecision(scope, id, { ...equivalent, observationIndex: 1 })).rejects.toMatchObject({ code: 'cast_idempotency_conflict' });
    await expect(repo.resolveDetail!(scope, id, { ...legacyRequest, action: 'confirm' })).rejects.toMatchObject({ code: 'cast_idempotency_conflict' });
    const listed = await repo.dismissedReview(scope, {});
    expect(listed.decisions).toHaveLength(1);
    await repo.reviewDecision(scope, id, { action: 'restore', decisionId: listed.decisions[0]!.decisionId, expectedCastRevision: result.revision, expectedBoundary: result.boundary, expectedReviewRevision: listed.reviewRevision, sourceHash: source.sourceHash, idempotencyKey: 'restore-legacy' });
    const accepted = await repo.resolveDetail!(scope, id, { ...legacyRequest, action: 'accept', idempotencyKey: 'accept-restored' });
    expect(accepted.disposition).toBe('accept');
    expect(accepted.observationId).toBeDefined();
  });

  async function reviewFixture(narration: string, worldContent: unknown = {}) {
    const worldId = randomUUID(), versionId = randomUUID(), campaignId = randomUUID(), turnId = randomUUID(), scope = { ownerUserId, campaignId };
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Review read')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)", [versionId, worldId, ownerUserId, JSON.stringify(worldContent)]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number) VALUES($1,$2,$3,'Review read',1)", [campaignId, ownerUserId, versionId]);
    await pool.query('INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,$4)', [turnId, ownerUserId, campaignId, narration]);
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
    await repo.initialize(scope);
    const source = buildCastDiscoverySource({ scope, turnId, turnNumber: 1, timelineRevision: 0, narrationRevision: 0, narration });
    const fence = async () => { const cast = await repo.current(scope); return { expectedCastRevision: cast.revision, expectedBoundary: cast.boundary, idempotencyKey: randomUUID() }; };
    const create = async (name: string, aliases: string[] = []) => (await repo.create(scope, { ...await fence(), name, aliases, profile: {} })).character;
    const observation = (value: string) => ({ field: 'appearance.description' as const, value, mode: 'fact' as const, speakerCharacterId: null, paragraphId: 'p1', quote: narration });
    const add = async (name: string, existingCharacterId: string | null = null, values: string[] = [], resolved?: { character: unknown; revision: number; boundary: unknown }) => {
      const id = randomUUID(), proposal = { localKey: id, name, aliases: [], existingCharacterId, identityEvidence: [{ paragraphId: 'p1', quote: narration }], observations: values.map(observation) };
      const receipt = resolved && { result: { ...resolved, candidateId: id, observationIds: [], pendingObservations: values.map((_, index) => ({ index, reason: 'claim_not_fact' })) } };
      await pool.query("INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,chunk_ordinal,local_key,source,proposal,reason,resolution_receipt) VALUES($1,$2,$3,0,$4,$5,$6,'identity_needs_review',$7)",
        [id, ownerUserId, campaignId, id, JSON.stringify(source), JSON.stringify(proposal), receipt ? JSON.stringify(receipt) : null]);
      return id;
    };
    const pages = async (view: 'all' | 'matches' | 'details' | 'review') => {
      const items: CastCandidateList['candidates'] = [];
      let cursor: string | null = null;
      do {
        const page: Awaited<ReturnType<typeof repo.candidates>> = await repo.candidates(scope, { view, limit: 1, ...(cursor ? { cursor } : {}) });
        expect(page.counts).toEqual((await repo.candidates(scope, { view: 'review' })).counts);
        items.push(...page.candidates); cursor = page.nextCursor;
      } while (cursor);
      return items;
    };
    return { scope, repo, source, fence, create, observation, add, pages };
  }

  it('feeds the list, the counts and the attention badges from one read', async () => {
    const f = await reviewFixture('Mara waits with Hob, Corin, Elena Vane and Aldous Vane. Vane nods.');
    const mara = await f.create('Mara'), hob = await f.create('Hob'), corin = await f.create('Corin'), aldous = await f.create('Aldous Vane');
    const snapshot = await f.repo.current(f.scope), starting = snapshot.characters.find(person => person.origin.kind === 'protagonist')!;
    const dismissed = await f.add('Elena Vane');
    await f.add('Hob', hob.id); await f.add('Corin', corin.id);
    const matched = await f.add('Vane', null), open = await f.add('the stranger', mara.id);
    const base = { revision: snapshot.revision, boundary: snapshot.boundary };
    await f.add('Corin', corin.id, ['tall'], { ...base, character: corin });
    const resolved = await f.add('Mara', mara.id, ['blue eyes', 'red hair'], { ...base, character: mara });
    await withTransaction(pool, client => insertHeldDetailsWithClient(client, { scope: f.scope, jobId: null, chunkOrdinal: 0, localKey: 'profile-edit', source: f.source,
      proposal: { localKey: 'profile-edit', name: starting.name, aliases: [], existingCharacterId: starting.id, identityEvidence: [{ paragraphId: 'p1', quote: f.observation('').quote }] },
      character: starting, ...base, held: [{ observation: f.observation('a scar'), reason: 'profile_edit_proposal' }] }));
    const attached = await f.repo.resolveCandidate!(f.scope, matched, { ...await f.fence(), action: 'attach', characterId: aldous.id });
    const detail = await f.repo.detail(f.scope, aldous.id);
    await f.repo.detachAttachment(f.scope, aldous.id, detail.autoMatches[0]!.eventId, { ...await f.fence(), expectedCharacterRevision: attached.character.revision });
    await f.repo.reviewDecision(f.scope, dismissed, { ...await f.fence(), action: 'dismiss_identity', expectedReviewRevision: 0, sourceHash: f.source.sourceHash });
    await f.repo.edit(f.scope, hob.id, { ...await f.fence(), expectedCharacterRevision: (await f.repo.detail(f.scope, hob.id)).character.revision, ignored: true });
    await f.repo.changeRemoval!(f.scope, corin.id, 'remove', { ...await f.fence(), expectedCharacterRevision: (await f.repo.detail(f.scope, corin.id)).character.revision });

    const items = await f.pages('review'), reopened = items.find(item => item.reason === 'detached_attachment')!;
    const proposal = items.find(item => item.reason === 'profile_edit_proposal')!;
    expect(reopened.proposal).toMatchObject({ name: 'Vane', existingCharacterId: null });
    expect(items.map(item => item.id)).toEqual([open, resolved, reopened.id, proposal.id].sort());
    const identities = items.filter(item => !item.resolvedCharacterId), details = items.flatMap(item => item.details ?? []);
    const counts = { identities: 2, details: 3 };
    expect({ identities: identities.length, details: details.length }).toEqual(counts);
    expect((await f.repo.candidates(f.scope, { view: 'review' })).counts).toEqual(counts);
    expect((await f.pages('matches')).map(item => item.id)).toEqual(identities.map(item => item.id));
    expect((await f.pages('details')).map(item => item.id)).toEqual([resolved, proposal.id].sort());
    expect((await f.pages('all')).map(item => item.id)).toEqual(items.map(item => item.id));

    const workspace = await f.repo.workspaceRead!(f.scope);
    expect(workspace.status.counts).toEqual({ ...counts, conflicts: 0, fleshOut: 0 });
    expect(workspace.attentionCounts).toEqual({ [mara.id]: { review: 3, conflict: 0 }, [starting.id]: { review: 1, conflict: 0 } });
    const withoutCharacter = identities.filter(item => !item.proposal.existingCharacterId).length;
    expect(withoutCharacter).toBe(1);
    expect(Object.values(workspace.attentionCounts!).reduce((sum, item) => sum + item.review, 0)).toBe(counts.identities + counts.details - withoutCharacter);
    expect(new Set(workspace.reviewIds)).toEqual(new Set([mara.id, starting.id]));
    // One entry per item, the undone match included.
    expect(workspace.status.tracking?.unresolvedCount).toBe(items.length);
    expect((await f.repo.discoveryStatus(f.scope)).unresolvedCount).toBe(items.length);
    expect((await f.repo.detail(f.scope, mara.id)).unresolvedCandidateIds.toSorted()).toEqual([open, resolved].sort());
    for (const hidden of [hob.id, corin.id, aldous.id]) expect((await f.repo.detail(f.scope, hidden)).unresolvedCandidateIds).toEqual([]);
  });

  it('suggests ranked answers for unresolved identities in the review view only', async () => {
    const f = await reviewFixture('Vane, Marsh, the manager, Corin, Hob and Mara talk.', { entities: [{ id: 'w1', name: 'Corin Marsh', kind: 'character' }] });
    const aldous = await f.create('Aldous Vane'), elena = await f.create('Elena Marsh'), mara = await f.create('Mara');
    const [vane, marsh, manager, corin, hob, proposed] = [await f.add('Vane'), await f.add('Marsh'), await f.add('the manager'), await f.add('Corin'), await f.add('Hob'), await f.add('Mara', aldous.id)];
    const snapshot = await f.repo.current(f.scope);
    const resolved = await f.add('Mara', mara.id, ['blue eyes'], { revision: snapshot.revision, boundary: snapshot.boundary, character: mara });
    const suggestions = Object.fromEntries((await f.repo.candidates(f.scope, { view: 'review' })).candidates.map(item => [item.id, item.suggestion]));
    expect(suggestions).toEqual({
      [vane]: { answer: 'same_as', targets: [{ characterId: aldous.id, reason: 'name_part' }] },
      // The world roster has another Marsh who is not in the cast.
      [marsh]: { answer: null, targets: [{ characterId: elena.id, reason: 'name_part' }] },
      [manager]: { answer: 'not_a_character', targets: [] },
      // Corin may be the world's Corin Marsh.
      [corin]: { answer: null, targets: [] },
      [hob]: { answer: 'new_character', targets: [] },
      [proposed]: { answer: 'same_as', targets: [{ characterId: mara.id, reason: 'exact_name' }, { characterId: aldous.id, reason: 'proposed' }] },
      [resolved]: undefined
    });
    for (const view of ['all', 'matches'] as const) for (const item of (await f.repo.candidates(f.scope, { view })).candidates) expect(item).not.toHaveProperty('suggestion');
    // A confirmed match teaches the phrase, and the next passage suggests it as a Learned alias.
    await f.repo.resolveCandidate!(f.scope, manager, { ...await f.fence(), action: 'attach', characterId: aldous.id });
    const again = await f.add('the manager');
    expect((await f.repo.candidates(f.scope, { view: 'review' })).candidates.find(item => item.id === again)?.suggestion)
      .toEqual({ answer: 'same_as', targets: [{ characterId: aldous.id, reason: 'learned_alias' }] });
  });

  it('skips and repeats nothing when an item is resolved between pages', async () => {
    const f = await reviewFixture('Hob, Corin, Elena, Mara and Vane talk.');
    const ids = [await f.add('Hob'), await f.add('Corin'), await f.add('Elena'), await f.add('Mara'), await f.add('Vane')].sort();
    const first = await f.repo.candidates(f.scope, { view: 'review', limit: 2 });
    expect(first.candidates.map(item => item.id)).toEqual(ids.slice(0, 2));
    // The cursor itself leaves the list.
    await f.repo.resolveCandidate!(f.scope, ids[1]!, { ...await f.fence(), action: 'create' });
    const second = await f.repo.candidates(f.scope, { view: 'review', limit: 2, cursor: first.nextCursor! });
    expect(second.candidates.map(item => item.id)).toEqual(ids.slice(2, 4));
    const third = await f.repo.candidates(f.scope, { view: 'review', limit: 2, cursor: second.nextCursor! });
    expect(third.candidates.map(item => item.id)).toEqual(ids.slice(4));
    expect(third.nextCursor).toBeNull();
    expect(third.counts).toEqual({ identities: 4, details: 0 });
  });

  it('hides what a Non-character rule blocks and never a known name', async () => {
    const f = await reviewFixture('The manager, the Harbour, the Fox, the Keeper and the manager of inns talk.', { entities: [{ id: 'w1', name: 'The Keeper', kind: 'character' }] });
    const aldous = await f.create('Aldous Vane', ['the Fox']);
    await f.add('The manager'); await f.add('the Harbour');
    const shown = [await f.add('the Fox'), await f.add('the Keeper'),
      await f.add('the manager of inns'), await f.add('the manager', aldous.id)];
    // An alias that is a known name in the cited passage keeps the item too, as at publication.
    const aliased = await f.add('manager');
    await pool.query(`UPDATE campaign_cast_discovery_candidates SET proposal=jsonb_set(proposal,'{aliases}','["the Fox"]') WHERE id=$1`, [aliased]);
    expect((await f.repo.workspaceRead!(f.scope, true)).status.counts.identities).toBe(7);
    await pool.query('UPDATE campaigns SET non_character_rules=$2 WHERE id=$1', [f.scope.campaignId, JSON.stringify(['manager', 'harbour', 'fox', 'keeper'])]);
    const list = await f.repo.candidates(f.scope, { view: 'review' }), ids = list.candidates.map(item => item.id);
    expect(ids).toEqual([...shown, aliased].sort());
    expect(list.counts).toEqual({ identities: 5, details: 0 });
    const workspace = await f.repo.workspaceRead!(f.scope, true);
    expect(workspace.status.counts).toEqual({ identities: 5, details: 0, conflicts: 0, fleshOut: 0 });
    expect(workspace.status.tracking?.unresolvedCount).toBe(5);
  });

  it('reads the world roster for the status only when a rule could block an item', async () => {
    const f = await reviewFixture('Corin waits.');
    const client = await pool.connect(), statements: string[] = [];
    const counted = { connect: async () => ({ query: async (...args: any[]) => { statements.push(String(args[0])); return (client.query as any)(...args); }, release() {} }) } as unknown as DatabasePool;
    const rosterReads = async () => {
      statements.length = 0;
      await createPostgresCampaignCastRepository(counted, { editingEnabled: true }).discoveryStatus(f.scope);
      return statements.filter(text => text.includes('w.content')).length;
    };
    try {
      await pool.query('UPDATE campaigns SET non_character_rules=$2 WHERE id=$1', [f.scope.campaignId, JSON.stringify(['manager'])]);
      expect(await rosterReads()).toBe(0);
      await f.add('Corin');
      expect(await rosterReads()).toBe(0);
      await f.add('the manager');
      expect(await rosterReads()).toBe(1);
    } finally { client.release(); }
  });
});
