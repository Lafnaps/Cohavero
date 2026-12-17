import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import {workspaceDatabase} from './config.ts';
import {listProjectFiles, previewProjectFile} from './document-reader.ts';
import {evaluateWindows} from './capacity.ts';
import {profiles, profilesForEngine, entities} from './catalog.ts';
import {effortLevels} from './effort.ts';
import {geminiProfileBinding, geminiProfileCatalog} from './gemini-integration.ts';
import {profileCanAttempt} from './gemini-profiles.ts';
import {canonicalProjectCatalog} from './harness-workflow/canonical-projects.ts';
import {modelConnections} from './models.ts';
import {sessionOverview} from './session-overview.ts';
import {createArchiveCompat} from './harness-workflow/archive-compat.ts';
import {readArchiveImage} from './archive-image-reader.ts';
import {nativeHistoryPage} from './harness-workflow/native-history-store.ts';
import {checkedNativePageBinding, savedNativePageBinding} from './harness-workflow/native-page-binding.ts';
import {describeNativeSource} from './harness-workflow/native-bootstrap.ts';
import {storageExport, resolveEventBodyStorage} from './storage-objects.ts';
import {createStorageReadStream} from './storage-codec.ts';
import {createHistoryReadAPI} from './harness-history/read-api.ts';
import {historyReadRequest} from './harness-workflow/history-http.ts';
import {readCanonicalArtifact, readNativeSourcePayload} from './harness-workflow/artifact-read.ts';
import {readWorkspaceSummary} from './workspace-summary.ts';
import {diagnosticMeasure} from './stall-diagnostics.ts';
import {archiveRevision, attentionRevision, historyRevision} from './history-revision.ts';
import {json, revisionJson, semanticEtag} from './http.ts';
import {findEntitySpec, normalizeEntityId} from './lane-identity.ts';
import {applyEntityDisplayNames, readEntityDisplayNames} from './entity-display-name.ts';
import {
  ProjectFolderError,
  projectCatalogFolders,
  readProjectFoldersSnapshot,
} from './project-folders.ts';
import {projectBlockingOverrideActions} from './lane-action-guards.ts';
import {isLaneEffectivelyStopped} from './owner-stop-store.ts';
import {
  getCachedSessionsResponse,
  getOrBuildInsightsSummary,
  runtimeProjectionFingerprint,
  setCachedSessionsResponse,
} from './read-cache.ts';
import type {ManagerContext} from './manager-context.ts';

/**
 * Pure read-only top-level HTTP GET routes extracted from `src/manager.ts`.
 * Never mutates operational state, SQLite rows, leases, or native writers.
 */
export async function handleManagerReadRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  parts: string[],
  ctx: ManagerContext,
): Promise<boolean> {
  const {
    cfg,
    store,
    workspaceMail,
    insights,
    dispatcher,
    capacity,
    projectCatalog,
    geminiCliCatalog,
    liveModelCatalog,
    archiveListCache,
    lanes,
  } = ctx;
  const isConversationRuntimeBusy = (cid: string) => lanes.isRuntimeBusy(cid);

  if (req.method === 'GET' && url.pathname.startsWith('/api/history-archives')) {
    const archive = createArchiveCompat(store.db);
    if (url.pathname === '/api/history-archives') {
      const project = url.searchParams.get('project') || '';
      if (project && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(project)) {
        throw Object.assign(Error('Archive project must be a UUID'), {status: 400});
      }
      const rev = archiveRevision(store.db);
      if (rev !== null) {
        const cached = archiveListCache.get(project);
        const conditional = req.headers['if-none-match'];
        const hasWildcard = (Array.isArray(conditional) ? conditional.join(',') : conditional || '')
          .split(',')
          .some((tag) => tag.trim() === '*');
        // Validate representation on wildcard If-None-Match: * cache misses so 409 archive errors are never masked by 304.
        if (hasWildcard && (!cached || cached.rev !== rev)) {
          const value = archive.list(project);
          archiveListCache.set(project, {rev, value});
          if (archiveListCache.size > 64) archiveListCache.delete(archiveListCache.keys().next().value!);
        }
        revisionJson(res, ['history-archives-v1', store.instanceId, project, rev], () => {
          const hit = archiveListCache.get(project);
          if (hit && hit.rev === rev) return hit.value;
          const value = archive.list(project);
          archiveListCache.set(project, {rev, value});
          if (archiveListCache.size > 64) archiveListCache.delete(archiveListCache.keys().next().value!);
          return value;
        });
        return true;
      }
      json(res, 200, archive.list(project));
      return true;
    }
    const picture = url.pathname.match(/^\/api\/history-archives\/([a-z0-9-]+)\/images\/([a-f0-9]+\.(?:png|jpg|webp|gif))$/);
    if (picture) {
      const image = readArchiveImage(store.db, picture[1], picture[2]);
      const bytes = image.content;
      res.writeHead(200, {
        'Content-Type': image.mime,
        'Content-Length': bytes.length,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=86400',
      });
      res.end(bytes);
      return true;
    }
    const session = url.pathname.match(/^\/api\/history-archives\/([a-z0-9-]+)\/([a-f0-9]{16})$/);
    if (session) {
      json(res, 200, archive.page(session[1], session[2], url.searchParams.get('before') || '', url.searchParams.get('q') || ''));
      return true;
    }
    json(res, 404, {error: 'Archive not found'});
    return true;
  }

  if (req.method === 'GET' && /^\/api\/conversations\/[0-9a-f-]{36}\/native-history$/i.test(url.pathname)) {
    const c = store.get(parts[2]);
    const pageOnly = url.searchParams.get('view') === 'page';
    let pageBinding;
    if (pageOnly || url.searchParams.has('binding')) {
      try {
        pageBinding =
          pageOnly && !url.searchParams.has('binding')
            ? savedNativePageBinding(c)
            : checkedNativePageBinding(c, url.searchParams.get('binding'));
      } catch (error: any) {
        json(res, error.status || 400, {
          error: error.message,
          ...(error.bindingChanged ? {bindingChanged: true} : {}),
          ...(error.pageOnlyUnavailable ? {pageOnlyUnavailable: true} : {}),
        });
        return true;
      }
    }
    const source = describeNativeSource(store.canonical.history, {
      engine: c.engine,
      profile: c.profile,
      sessionId: c.nativeId,
      ...(c.executionHostId ? {executionHostId: c.executionHostId} : {}),
    });
    const page = nativeHistoryPage(store.canonical.history, c, url.searchParams.get('cursor') || '');
    if (c.engine === 'gemini') {
      json(res, 200, {
        ...page,
        source,
        pageBinding,
        coverage: 'unknown',
        nativeFormat: 'sqlite',
        reason: 'opaque_native_replay_not_projected',
        warning:
          'Native Gemini history is stored as opaque SQLite. Managed turn messages remain available in chat; anonymous replay does not restore turn bindings.',
      });
      return true;
    }
    if (pageOnly) {
      if (
        !source.sourceId ||
        source.capability.read !== true ||
        ['unknown', 'unavailable'].includes(source.state) ||
        page.coverage !== 'retained_native_snapshot'
      ) {
        json(res, 409, {
          error: 'Page source is not yet verified. Standard read with state verification is available.',
          pageOnlyUnavailable: true,
        });
        return true;
      }
      json(res, 200, {...page, source, pageBinding});
      return true;
    }
    const currentSession = await ctx.sessions.currentSessionForConversation(c);
    if (pageBinding) {
      try {
        checkedNativePageBinding(store.get(c.id), url.searchParams.get('binding'));
      } catch (error: any) {
        json(res, error.status || 409, {
          error: error.message,
          ...(error.bindingChanged ? {bindingChanged: true} : {}),
          ...(error.pageOnlyUnavailable ? {pageOnlyUnavailable: true} : {}),
        });
        return true;
      }
    }
    json(res, 200, {...page, source, ...(pageBinding ? {pageBinding} : {}), currentSession});
    return true;
  }

  const renameInfo = url.pathname.match(/^\/api\/entities\/([0-9a-f-]{36})\/rename-info$/i);
  if (renameInfo && req.method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    const entityId = normalizeEntityId(renameInfo[1]);
    const spec = entityId ? findEntitySpec(entities(cfg), {entityId}) : undefined;
    if (!spec) {
      json(res, 404, {error: 'Lane not found'});
      return true;
    }
    const displayNames = readEntityDisplayNames(store.db);
    const customDisplayName = entityId ? displayNames.get(entityId) ?? null : null;
    const charterTitle = spec.title || spec.entity;
    json(res, 200, {
      entityId: spec.id,
      project: spec.project,
      entity: spec.entity,
      title: customDisplayName || charterTitle,
      charterTitle,
      customDisplayName,
    });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/storage/objects/export') {
    const item = storageExport(
      store.db,
      {namespace: url.searchParams.get('namespace') || '', id: url.searchParams.get('id') || ''},
      path.dirname(workspaceDatabase(cfg)),
    );
    res.writeHead(200, {
      'Content-Type': item.mime,
      'Content-Length': item.bytes,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(item.filename)}`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(item.sha256 ? {'X-Content-SHA256': item.sha256} : {}),
    });
    item.stream.on('error', () => res.destroy());
    res.on('close', () => item.stream.destroy());
    item.stream.pipe(res);
    return true;
  }

  if (url.pathname.startsWith('/api/history/v1/') && !(url.pathname === '/api/history/v1/native-refresh' && req.method === 'POST')) {
    if (req.method !== 'GET') {
      json(res, 405, {error: 'History content is written only by the canonical Store writer'});
      return true;
    }
    if (url.pathname === '/api/history/v1/source-payload') {
      const result = readNativeSourcePayload(
        store.db,
        {namespace: url.searchParams.get('namespace') || '', id: url.searchParams.get('id') || ''},
        url.searchParams.get('kind') === 'observation',
      );
      res.writeHead(200, {
        'Content-Type': result.mime,
        'Content-Length': result.content.length,
        'Content-Disposition': 'attachment',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(result.content);
      return true;
    }
    if (['/api/history/v1/artifact', '/api/history/v1/artifact-content'].includes(url.pathname)) {
      const download = url.pathname.endsWith('-content');
      const result = readCanonicalArtifact(
        store.db,
        {namespace: url.searchParams.get('namespace') || '', id: url.searchParams.get('id') || ''},
        download,
      );
      if (download && 'content' in result) {
        res.writeHead(200, {
          'Content-Type': result.mime,
          'Content-Disposition': 'attachment',
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'X-Content-Type-Options': 'nosniff',
          'Content-Length': result.content.length,
          'Cache-Control': 'no-store',
        });
        res.end(result.content);
        return true;
      }
      json(res, 200, result);
      return true;
    }
    const api = createHistoryReadAPI(
      store.canonical.history,
      (id) => !!store.db.prepare('SELECT 1 FROM history_projects WHERE project_id=?').get(id),
    );
    json(res, 200, await historyReadRequest(url, api));
    return true;
  }

  if (req.method === 'GET' && parts[1] === 'conversations' && parts[3] === 'message-text' && parts[4]) {
    store.get(parts[2]);
    const message = store.message(decodeURIComponent(parts[4]));
    if (!message || message.conversationId !== parts[2]) throw Error('Message not found in this chat');
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': 'attachment; filename="message.txt"',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(message.text);
    return true;
  }

  if (req.method === 'GET' && parts[1] === 'conversations' && parts[3] === 'event-body' && parts[4]) {
    store.get(parts[2]);
    const file = store.eventBodyFile(parts[2], parts[4]);
    const storage = resolveEventBodyStorage(store.db, path.dirname(workspaceDatabase(cfg)), url.pathname);
    const bytes = storage?.logicalBytes ?? fs.statSync(file).size;
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': 'attachment; filename="event.json"',
      'Content-Length': bytes,
      'X-Content-Type-Options': 'nosniff',
    });
    const stream = createStorageReadStream(file, storage);
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
    return true;
  }

  if (['/api/project-files', '/api/project-file'].includes(url.pathname) && req.method === 'GET') {
    const chat = url.searchParams.get('chat');
    const target = chat
      ? store.get(chat)
      : entities(cfg).find((e) => e.project === url.searchParams.get('project') && e.entity === url.searchParams.get('entity'));
    if (!target) throw Object.assign(Error('Project or chat not found'), {status: 404});
    const root = target.cwd;
    const relative = url.searchParams.get('path') || '';
    if (url.pathname === '/api/project-files') {
      json(res, 200, listProjectFiles(root, url.searchParams.get('q') || ''));
      return true;
    }
    json(res, 200, previewProjectFile(root, relative));
    return true;
  }

  if (url.pathname === '/api/insights' && req.method === 'GET') {
    const fromValue = url.searchParams.get('from');
    const from = fromValue === null ? undefined : Number(fromValue);
    if (from !== undefined && (!Number.isSafeInteger(from) || from < 1)) {
      throw Object.assign(Error('Invalid page offset'), {status: 400});
    }
    const limitParam = url.searchParams.get('limit');
    const limit = limitParam !== null ? Number(limitParam) : undefined;
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)) {
      throw Object.assign(Error('Invalid page limit'), {status: 400});
    }
    const cursorParam = url.searchParams.get('cursor');
    const cursor = cursorParam !== null && cursorParam !== '' ? cursorParam.trim() : undefined;
    if (cursor !== undefined) {
      const validDurable = cursor === 'durable';
      const validLive = /^live:[1-9]\d*$/.test(cursor) && Number.isSafeInteger(Number(cursor.slice(5)));
      const validSeq = /^[1-9]\d*$/.test(cursor) && Number.isSafeInteger(Number(cursor));
      if (!validDurable && !validLive && !validSeq) {
        throw Object.assign(Error('Invalid page cursor'), {status: 400});
      }
    }
    const projectFilter = url.searchParams.get('project') || '';
    const kindFilter = url.searchParams.get('kind') || '';
    const enrichStaleClose = (items: any[]) =>
      items.map((item) => {
        if (!item?.workId || item.status !== 'running') return item;
        try {
          const w = workspaceMail.get(item.workId);
          if (workspaceMail.canCloseStaleRunning(w, isConversationRuntimeBusy)) {
            return {...item, canCloseStale: true};
          }
        } catch {}
        return item;
      });
    if (url.searchParams.get('view') === 'summary') {
      const chat = url.searchParams.get('chat') || '';
      const attRev = attentionRevision(store.db);
      const archRev = chat ? archiveRevision(store.db) : 0;
      const liveSnapshot = insights.captureLiveSnapshot(isConversationRuntimeBusy);
      const enrichWithSnapshot = (items: any[]) =>
        items.map((item) =>
          item?.workId && item.status === 'running' && liveSnapshot.staleClosableIds.has(item.workId)
            ? {...item, canCloseStale: true}
            : item,
        );
      const buildSummary = () => {
        const summary = insights.attentionSummary(chat, from, liveSnapshot.live);
        return {
          items: enrichWithSnapshot(summary.items),
          counts: summary.counts,
          indexing: insights.indexing,
          indexErrors: insights.indexErrors,
          indexWarnings: insights.indexWarnings,
        };
      };
      if (attRev !== null && archRev !== null) {
        // Include live synchronous attention items + in-memory canCloseStale state in the ETag
        // so live work/chat/question/busy transitions invalidate HTTP 304 immediately with 0 SQLite writes.
        const revTuple = [
          'insights-summary-v2',
          store.instanceId,
          chat,
          from ?? null,
          attRev,
          chat ? historyRevision(store.db, chat) : null,
          archRev,
          insights.indexing,
          insights.indexErrors,
          insights.indexWarnings,
          liveSnapshot.signature,
        ];
        revisionJson(res, revTuple, () =>
          getOrBuildInsightsSummary(ctx.state, JSON.stringify(revTuple), buildSummary),
        );
      } else {
        json(res, 200, buildSummary());
      }
      return true;
    }
    if (projectFilter || kindFilter || limit !== undefined || cursor !== undefined) {
      const page = insights.attentionPage({
        project: projectFilter,
        kind: kindFilter,
        limit: limit ?? 150,
        cursor,
      });
      json(res, 200, {
        items: enrichStaleClose(page.items),
        total: page.total,
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
        indexing: insights.indexing,
        indexErrors: insights.indexErrors,
        indexWarnings: insights.indexWarnings,
      });
      return true;
    }
    json(res, 200, {
      items: enrichStaleClose(insights.attention()),
      indexing: insights.indexing,
      indexErrors: insights.indexErrors,
      indexWarnings: insights.indexWarnings,
    });
    return true;
  }

  if (url.pathname === '/api/search' && req.method === 'GET') {
    json(res, 200, {
      ...insights.searchPage(url.searchParams.get('q') || '', Object.fromEntries(url.searchParams)),
      indexing: insights.indexing,
      indexErrors: insights.indexErrors,
      indexWarnings: insights.indexWarnings,
    });
    return true;
  }

  if (url.pathname === '/api/search/entry' && req.method === 'GET') {
    json(res, 200, insights.entry(url.searchParams.get('id') || ''));
    return true;
  }

  if (url.pathname === '/api/search/context' && req.method === 'GET') {
    json(
      res,
      200,
      insights.context(url.searchParams.get('id') || '', url.searchParams.has('radius') ? Number(url.searchParams.get('radius')) : 5),
    );
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/dispatcher') {
    const dir = workspaceMail.directory();
    const directoryById = new Map(dir.map((e) => [e.id.toLowerCase(), e]));
    const directoryByKey = new Map(dir.map((e) => [`${e.project}\0${e.entity}`, e]));
    const activeWorksByTarget = new Map<string, ReturnType<typeof workspaceMail.activeWorks>>();
    for (const w of workspaceMail.activeWorks()) {
      let bucket = activeWorksByTarget.get(w.to);
      if (!bucket) {
        bucket = [];
        activeWorksByTarget.set(w.to, bucket);
      }
      bucket.push(w);
    }
    const autoDispatch = dispatcher.autoDispatchState();
    json(res, 200, {
      activatedAt: dispatcher.activatedAt,
      autoDispatch,
      error: workspaceMail.registryError || dispatcher.error,
      entities: dispatcher.list().map((row) => {
        const registered =
          (row.entityId ? directoryById.get(row.entityId.toLowerCase()) : undefined) ??
          directoryByKey.get(`${row.project}\0${row.entity}`);
        const work = registered ? activeWorksByTarget.get(registered.id) || [] : [];
        const projectMode = workspaceMail.projectMode(row.project);
        let effectiveState: string;
        let effectiveReason: string;
        if (row.state === 'error') {
          effectiveState = 'error';
          effectiveReason = row.reason;
        } else if (dispatcher.stopped) {
          effectiveState = 'paused';
          effectiveReason = 'Dispatcher is stopped';
        } else if (projectMode === 'paused') {
          effectiveState = 'paused';
          effectiveReason = 'Project is paused by owner';
        } else if (cfg.dispatcherEnabled === false || !autoDispatch.enabled) {
          effectiveState = 'paused';
          effectiveReason = 'Auto-dispatch of new work items is disabled';
        } else {
          effectiveState = 'auto';
          effectiveReason = 'Auto-dispatch of new work items is enabled';
        }
        return {
          ...row,
          mode: projectMode === 'paused' || dispatcher.stopped ? 'paused' : 'auto',
          projectMode,
          state: effectiveState,
          supported: row.supported || !!registered?.present,
          common: !!registered,
          pending: work.length,
          reason: effectiveState === 'auto' ? work[0]?.reason || effectiveReason : effectiveReason,
          workReason: work[0]?.reason || '',
          messages: [],
        };
      }),
    });
    return true;
  }

  if (url.pathname === '/api/workspace' && req.method === 'GET') {
    const selector = url.searchParams.get('entity');
    const selected = selector ? workspaceMail.resolve(selector) : null;
    if (url.searchParams.get('view') === 'summary') {
      const value = diagnosticMeasure(
        'projection.workspace_summary',
        () => readWorkspaceSummary(workspaceMail, selected?.id),
        {},
        {entryStack: true},
      );
      json(res, 200, value);
      return true;
    }
    const observations = await ctx.sessions.currentSessionViews(undefined, () => res.destroyed);
    if (res.destroyed) return true;
    const byEntity = new Map<string, any>();
    const byConversation = new Map<string, any>();
    for (const o of observations) {
      byEntity.set(o.identity.projectId + '/' + o.identity.entityName, o);
      if (o.identity.entityId) byEntity.set(o.identity.entityId.toLowerCase(), o);
      if (o.identity.conversationId) byConversation.set(o.identity.conversationId, o);
    }
    const limitParam = Number(url.searchParams.get('limit') || 100);
    const completedLimit = Number.isSafeInteger(limitParam) && limitParam >= 1 && limitParam <= 500 ? limitParam : 100;
    const all = workspaceMail.list(selected?.id);
    const recent = new Set(all.slice(-completedLimit).map((w) => w.id));
    json(res, 200, {
      error: workspaceMail.registryError,
      entities: workspaceMail.directory().map((e) => ({
        ...e,
        mode: ctx.dispatch.workspaceMode(e),
        projectMode: workspaceMail.projectMode(e.project),
        currentSession: byEntity.get(e.id.toLowerCase()) || byEntity.get(e.project + '/' + e.entity),
      })),
      work: all
        .filter((w) => recent.has(w.id) || !['completed', 'cancelled'].includes(w.status))
        .map((w) => {
          const canCloseStale = workspaceMail.canCloseStaleRunning(w, isConversationRuntimeBusy);
          let overrideActions: ReturnType<typeof projectBlockingOverrideActions> | undefined;
          if (['waiting_owner', 'uncertain'].includes(w.status) && w.conversationId) {
            try {
              const conv = store.get(w.conversationId);
              const obs = byConversation.get(conv.id);
              let historicalError: string | undefined;
              try {
                ctx.dispatch.assertCurrentEntity(conv);
              } catch (err: any) {
                historicalError = err?.message || 'Conversation is no longer the current session of this entity';
              }
              overrideActions = projectBlockingOverrideActions({
                externalActive: obs?.execution?.kind === 'external_run',
                historicalError,
                busy: ctx.lanes.isBusy(conv.id, {includeRequests: true}) || conv.status === 'running',
                conversationStatus: conv.status,
                stopped: isLaneEffectivelyStopped(store.db, conv),
                lanePaused: conv.status === 'paused_by_owner' || Boolean(conv.ownerStop?.stopped),
                blockingIncomingCount: workspaceMail.blockingIncomingWorks(conv.id).length,
              });
            } catch {}
          }
          return {
            ...w,
            fromLabel: workspaceMail.label(w.from),
            toLabel: workspaceMail.label(w.to),
            children: workspaceMail.children(w.id).map((c) => c.id),
            ...(canCloseStale ? {canCloseStale: true} : {}),
            ...(overrideActions ? {overrideActions} : {}),
          };
        }),
    });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/model-catalog') {
    res.setHeader('Cache-Control', 'no-store');
    const engineParam = (url.searchParams.get('engine') || '').trim();
    if (engineParam !== 'codex' && engineParam !== 'claude' && engineParam !== 'gemini') {
      json(res, 400, {error: 'Specify a supported engine (codex, claude, or gemini).'});
      return true;
    }
    const profileParam = (url.searchParams.get('profile') || '').trim();
    const refresh = url.searchParams.get('refresh') === '1';
    let engineProfiles: ReturnType<typeof profilesForEngine>;
    try {
      engineProfiles = profilesForEngine(cfg, engineParam);
    } catch (err: any) {
      const msg = err instanceof Error ? err.message : String(err || 'Engine configuration is unavailable');
      if (engineParam === 'gemini') {
        const declared = cfg.geminiProfiles || [];
        const matched = profileParam ? declared.find((p) => p?.id === profileParam) : declared[0];
        if (!matched) {
          json(res, 404, {error: profileParam ? 'Profile not found.' : 'No available profile found.'});
          return true;
        }
        json(res, 200, {
          catalog: {
            version: 1,
            engine: 'gemini',
            profile: matched.id,
            local: false,
            observedAt: new Date().toISOString(),
            source: 'fallback',
            models: [],
            supportsSpeed: false,
            warning: msg,
          },
          warning: msg,
        });
        return true;
      }
      json(res, 404, {error: profileParam ? 'Profile not found.' : 'No available profile found.'});
      return true;
    }
    const targetProfile = profileParam
      ? engineProfiles.find((p) => p.id === profileParam)
      : engineProfiles.find((p) => p.hasLogin || p.local || engineParam === 'gemini') || engineProfiles[0];
    if (!targetProfile) {
      json(res, 404, {error: profileParam ? 'Profile not found.' : 'No available profile found.'});
      return true;
    }
    try {
      const catalog = await liveModelCatalog.readForEngineProfile(engineParam, targetProfile.id, store.conversations(), {
        refresh,
        fallbackModel: targetProfile.model || undefined,
        fallbackEffort: targetProfile.effort || undefined,
      });
      json(res, 200, {catalog, ...(catalog.warning ? {warning: catalog.warning} : {})});
    } catch (err: any) {
      const fallbackModel = (targetProfile.model || '').trim();
      const msg = err instanceof Error ? err.message : String(err || 'Failed to load model catalog');
      json(res, 200, {
        catalog: {
          version: 1,
          engine: engineParam,
          profile: targetProfile.id,
          local: !!targetProfile.local,
          observedAt: new Date().toISOString(),
          source: 'fallback',
          models: fallbackModel
            ? [
                {
                  id: fallbackModel,
                  displayName: fallbackModel,
                  efforts: targetProfile.local ? [] : effortLevels(engineParam),
                  defaultEffort: targetProfile.local ? null : targetProfile.effort || 'medium',
                  speedTiers: [],
                },
              ]
            : [],
          supportsSpeed: false,
          warning: msg,
        },
        warning: msg,
      });
    }
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/gemini/catalog') {
    const roots = geminiProfileBinding(cfg, {engine: 'gemini', profile: url.searchParams.get('profile') || ''});
    const refresh = url.searchParams.get('refresh') === '1';
    json(res, 200, await geminiCliCatalog.read(roots, {refresh}));
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/project-folders') {
    try {
      const visibleProjects = canonicalProjectCatalog(store.db, projectCatalog.value.projects);
      const snapshot = readProjectFoldersSnapshot(store.db, {readInputsActive: store.readInputs.active});
      const projected = projectCatalogFolders(snapshot, visibleProjects);
      json(res, 200, {folders: projected.projectFolders});
    } catch (error) {
      if (error instanceof ProjectFolderError) {
        json(res, error.status, {ok: false, error: error.message, code: error.code});
        return true;
      }
      throw error;
    }
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/catalog') {
    let projectedProjects: any[];
    let projectedFolders: any[];
    try {
      const visibleProjects = canonicalProjectCatalog(store.db, projectCatalog.value.projects);
      const snapshot = readProjectFoldersSnapshot(store.db, {readInputsActive: store.readInputs.active});
      const projected = projectCatalogFolders(snapshot, visibleProjects);
      projectedProjects = projected.projects;
      projectedFolders = projected.projectFolders;
    } catch (error) {
      if (error instanceof ProjectFolderError) {
        json(res, error.status, {ok: false, error: error.message, code: error.code});
        return true;
      }
      throw error;
    }
    const displayNames = readEntityDisplayNames(store.db);
    const projectedEntities = applyEntityDisplayNames(displayNames, projectCatalog.value.entities);
    const projectsWithDisplayNames = projectedProjects.map((proj) => ({
      ...proj,
      entities: Array.isArray(proj.entities) ? applyEntityDisplayNames(displayNames, proj.entities) : proj.entities,
    }));
    json(res, 200, {
      profiles: profiles(cfg).map((p) => ({
        ...Object.fromEntries(Object.entries(p).filter(([k]) => k !== 'path')),
        ...(p.engine === 'gemini'
          ? {
              canAttempt: profileCanAttempt(p),
              geminiCatalog: geminiProfileCatalog(store.conversations(), {
                id: p.id,
                path: p.path,
                appDataDir: p.geminiAppDataDir!,
              }),
            }
          : {}),
        state: store.profileState(p.id),
        quota: (() => {
          const q = evaluateWindows(capacity.account(p).windows, p.engine, p.model);
          return {
            profile: p.id,
            known: q.known,
            used: q.remaining === null ? null : (100 - q.remaining) / 100,
            blockedUntil: q.blockedUntil,
            nextWindow: q.nextReset,
          };
        })(),
      })),
      entities: projectedEntities,
      projects: projectsWithDisplayNames,
      projectFolders: projectedFolders,
      directory: workspaceMail.directory().map((d) => ({
        id: d.id,
        project: d.project,
        entity: d.entity,
        title: (normalizeEntityId(d.id) && displayNames.get(normalizeEntityId(d.id)!)) || d.title || '',
        aliases: d.aliases || [],
        present: d.present,
      })),
      connections: modelConnections(cfg),
      sync: {
        revision: projectCatalog.value.revision,
        checkedAt: projectCatalog.value.checkedAt,
        error: projectCatalog.value.error,
      },
      testMode: cfg.testMode,
    });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/sessions') {
    const startFp = runtimeProjectionFingerprint(ctx);
    const cached = getCachedSessionsResponse(ctx.state, startFp);
    if (cached) {
      json(res, 200, cached.payload, cached.validator);
      return true;
    }
    const snapshot = ctx.sessions.displayRunSnapshot();
    if (res.destroyed) return true;
    const overview = diagnosticMeasure(
      'projection.session_overview',
      () => sessionOverview(cfg, projectCatalog.value.entities, snapshot),
      {count: projectCatalog.value.entities.length},
      {entryStack: true},
    );
    const currentSessions = await ctx.sessions.currentSessionViews(snapshot, () => res.destroyed);
    if (res.destroyed) return true;
    const payload = {...overview, currentSessions};
    const {observedAt: _overviewAt, checkedAt: _checkedAt, ...stableOverview} = overview as any;
    const validator = semanticEtag(res, {
      ...stableOverview,
      currentSessions: currentSessions.map((s: any) => {
        const {
          observedAt: _obsAt,
          processObservedAt: _procAt,
          observationOrder: _ord,
          attention: sAtt,
          ...stableSession
        } = s || {};
        const stableAtt = sAtt && typeof sAtt === 'object' ? {...sAtt, revision: undefined} : sAtt;
        const semanticVersion = ctx.sessions.semanticVersionFor?.(s) ?? 0;
        return {...stableSession, attention: stableAtt, _semanticVersion: semanticVersion};
      }),
    });
    if (runtimeProjectionFingerprint(ctx) === startFp) {
      setCachedSessionsResponse(ctx.state, {
        fingerprint: startFp,
        at: Date.now(),
        payload,
        validator,
      });
    }
    json(res, 200, payload, validator);
    return true;
  }

  return false;
}
