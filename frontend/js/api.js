// api.js - API client with offline cache and operation-queue synchronization
(function () {
  const Scholaris = window.Scholaris = window.Scholaris || { utils: {} };
  const { createId } = window.ScholarisUtils;
  const ScholarisStateApi = window.ScholarisStateApi;
  const apiHost = window.location.hostname === '127.0.0.1' ? '127.0.0.1' : 'localhost';
  const API_BASE = localStorage.getItem('scholaris_api_base') || `http://${apiHost}:8000/api/v1`;
  const USER_KEY = 'scholaris_api_user';
  const QUEUE_KEY = 'scholaris_sync_queue';
  const SYNC_STATE_KEY = 'scholaris_sync_state';
  const MAX_RETRIES = 5;
  const MAX_QUEUE_OPERATIONS = 500;
  const QUEUE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
  const RETRYABLE_STATES = new Set(['pending', 'retryable']);
  let authenticated = false;
  let currentUserId = null;
  let syncing = false;
  let forcedOffline = typeof navigator !== 'undefined' && navigator.onLine === false;

  function token() {
    return '';
  }

  function isAuthenticated() {
    return authenticated;
  }

  function cookie(name) {
    const value = document.cookie.split('; ').find((entry) => entry.startsWith(`${name}=`));
    return value ? decodeURIComponent(value.slice(name.length + 1)) : '';
  }

  function readQueue() {
    try {
      const queue = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
      const cutoff = Date.now() - QUEUE_RETENTION_MS;
      const retained = queue.filter(operation => {
        const timestamp = operation.updatedAt || operation.createdAt;
        if (!timestamp) return true;
        const updated = Date.parse(timestamp);
        if (!Number.isFinite(updated) || updated >= cutoff) return true;
        return RETRYABLE_STATES.has(operation.state) || operation.state === 'syncing';
      });
      if (retained.length !== queue.length) {
        localStorage.setItem(QUEUE_KEY, JSON.stringify(retained));
        Scholaris.events?.emit('sync-queue-cleaned', {
          removed: queue.length - retained.length,
          reason: 'retention'
        });
      }
      return retained;
    } catch (_) { return []; }
  }

  function writeQueue(queue) {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
    Scholaris.events?.emit('sync-state-changed', getSyncState());
  }

  function getSyncState() {
    const queue = readQueue().filter(operation => !currentUserId || operation.userId === currentUserId);
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(SYNC_STATE_KEY) || '{}'); } catch (_) {}
    const pending = queue.filter(operation => RETRYABLE_STATES.has(operation.state)).length;
    const conflicts = queue.filter(operation => operation.state === 'conflict').length;
    const permanent = queue.filter(operation => operation.state === 'permanent').length;
    return {
      pending,
      failed: conflicts + permanent,
      conflicts,
      permanent,
      lastSyncAt: saved.lastSyncAt || null,
      status: syncing
        ? 'syncing'
        : conflicts
          ? 'conflict'
          : permanent
            ? 'permanent'
            : pending
              ? 'pending'
              : 'synced'
    };
  }

  function setLastSync() {
    localStorage.setItem(SYNC_STATE_KEY, JSON.stringify({ lastSyncAt: new Date().toISOString() }));
  }

  function isMutating(options) {
    return options.method && !['GET', 'HEAD', 'OPTIONS'].includes(options.method.toUpperCase());
  }

  function isNetworkFailure(error) {
    return error instanceof TypeError || error.status === undefined;
  }

  function isOffline() {
    return forcedOffline || (typeof navigator !== 'undefined' && navigator.onLine === false);
  }

  function isRetryableFailure(error) {
    return isNetworkFailure(error)
      || error.status === 408
      || error.status === 425
      || error.status === 429
      || error.status >= 500;
  }

  function classifySyncFailure(error, attempts) {
    if (error.code === 'VERSION_CONFLICT') return 'conflict';
    if (isRetryableFailure(error) || error.status === 401) {
      return attempts < MAX_RETRIES ? 'retryable' : 'permanent';
    }
    return 'permanent';
  }

  function enqueueOperation(path, options, { state = 'pending', error = null } = {}) {
    const queue = readQueue();
    const userOperations = queue.filter(operation => operation.userId === currentUserId);
    if (userOperations.length >= MAX_QUEUE_OPERATIONS) {
      return null;
    }
    const idempotencyKey = options.headers?.['X-Idempotency-Key'];
    const operation = {
      id: idempotencyKey || createId('op'),
      userId: currentUserId,
      path,
      method: (options.method || 'GET').toUpperCase(),
      body: typeof options.body === 'string' ? options.body : null,
      headers: { ...(options.headers || {}) },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      attempts: 0,
      state,
      operation: options.operation || `${(options.method || 'GET').toUpperCase()} ${path}`,
      ...(error ? { error } : {})
    };
    queue.push(operation);
    writeQueue(queue);
    return operation;
  }

  async function request(path, options = {}) {
    const { skipQueue, ...fetchOptions } = options;
    const headers = { ...(options.headers || {}) };
    if (isMutating(options) && !headers['X-Idempotency-Key']) {
      headers['X-Idempotency-Key'] = createId('op');
    }
    if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    if (options.method && !['GET', 'HEAD', 'OPTIONS'].includes(options.method.toUpperCase())) {
      const csrf = cookie('csrf_token');
      if (csrf) headers['X-CSRF-Token'] = csrf;
      else delete headers['X-CSRF-Token'];
    }

    if (authenticated && isMutating(options) && !skipQueue && isOffline()) {
      const operation = enqueueOperation(path, { ...options, headers });
      if (!operation) {
        const queueError = new Error(`The local change queue is full (${MAX_QUEUE_OPERATIONS} operations). Open Pending Changes and resolve or discard work before saving another change.`);
        queueError.queueFull = true;
        queueError.syncState = 'queue-full';
        throw queueError;
      }
      const queuedError = new Error(`Saved offline and queued for synchronization (${operation.id}).`);
      queuedError.queued = true;
      queuedError.operationId = operation.id;
      queuedError.syncState = 'retryable';
      throw queuedError;
    }

    let response;
    try {
      response = await fetch(`${API_BASE}${path}`, { ...fetchOptions, headers, credentials: 'include' });
    } catch (error) {
      if (authenticated && isMutating(options) && !skipQueue && isNetworkFailure(error)) {
        const operation = enqueueOperation(path, { ...options, headers });
        if (!operation) {
          const queueError = new Error(`The local change queue is full (${MAX_QUEUE_OPERATIONS} operations). Open Pending Changes and resolve or discard work before saving another change.`);
          queueError.queueFull = true;
          queueError.syncState = 'queue-full';
          throw queueError;
        }
        const queuedError = new Error(`Saved offline and queued for synchronization (${operation.id}).`);
        queuedError.queued = true;
        queuedError.operationId = operation.id;
        queuedError.syncState = 'retryable';
        throw queuedError;
      }
      throw error;
    }
    if (!response.ok) {
      let payload = null;
      try {
        payload = await response.json();
      } catch (_) {
        // Keep the HTTP status when the server did not return JSON.
      }
      const error = Scholaris.utils.business.apiError(response, payload);
      if (
        isMutating(options)
        && authenticated
        && !skipQueue
      ) {
        const state = error.code === 'VERSION_CONFLICT' ? 'conflict' : classifySyncFailure(error, 0);
        const operation = enqueueOperation(path, { ...options, headers }, {
          state,
          error: error.message
        });
        if (!operation) {
          const queueError = new Error(`The local change queue is full (${MAX_QUEUE_OPERATIONS} operations). Open Pending Changes and resolve or discard work before saving another change.`);
          queueError.queueFull = true;
          queueError.syncState = 'queue-full';
          throw queueError;
        }
        error.operationId = operation.id;
        error.syncState = state;
        error.queued = state === 'retryable';
      }
      throw error;
    }
    if (response.status === 204) return null;
    return response.json();
  }

  async function flushSyncQueue() {
    if (!authenticated || syncing || isOffline()) return;
    const queue = readQueue().filter(operation =>
      RETRYABLE_STATES.has(operation.state) && operation.userId === currentUserId
    );
    if (!queue.length) return;
    syncing = true;
    Scholaris.events?.emit('sync-started', { pending: queue.length });
    Scholaris.events?.emit('sync-state-changed', getSyncState());
    let syncError = null;
    try {
      for (const operation of queue) {
        const current = readQueue().find(item => item.id === operation.id && item.userId === currentUserId);
        if (!current || !RETRYABLE_STATES.has(current.state)) continue;
        current.attempts += 1;
        current.updatedAt = new Date().toISOString();
        current.state = 'syncing';
        writeQueue(readQueue().map(item => item.id === current.id ? current : item));
        try {
          const opHeaders = { ...current.headers };
          delete opHeaders['X-CSRF-Token'];
          await request(current.path, {
            method: current.method,
            headers: opHeaders,
            body: current.body,
            skipQueue: true
          });
          writeQueue(readQueue().filter(item => item.id !== current.id));
        } catch (error) {
          const latest = readQueue().map(item => item.id === current.id
            ? {
                ...item,
                state: classifySyncFailure(error, current.attempts),
                updatedAt: new Date().toISOString(),
                error: error.message
              }
            : item);
          writeQueue(latest);
          syncError = error;
        }
      }
      setLastSync();
      if (syncError) {
        Scholaris.events?.emit('sync-failed', { error: syncError, state: getSyncState() });
      } else {
        Scholaris.events?.emit('sync-completed', { state: getSyncState() });
      }
    } finally {
      syncing = false;
      Scholaris.events?.emit('sync-state-changed', getSyncState());
    }
  }

  function resolveSyncConflict(operationId, strategy = 'server-wins') {
    const queue = readQueue();
    const operation = queue.find(item => item.id === operationId && item.userId === currentUserId);
    if (!operation) return false;
    if (strategy === 'client-wins') {
      operation.state = 'pending';
      operation.attempts = 0;
      operation.updatedAt = new Date().toISOString();
      try {
        const body = JSON.parse(operation.body || '{}');
        delete body.expected_updated_at;
        operation.body = JSON.stringify(body);
      } catch (_) {}
    } else {
      queue.splice(queue.indexOf(operation), 1);
    }
    writeQueue(queue);
    if (strategy === 'client-wins') flushSyncQueue();
    return true;
  }

  function getSyncConflicts() {
    return readQueue().filter(operation =>
      operation.userId === currentUserId
      && operation.state === 'conflict'
    );
  }

  function getSyncReviewOperations() {
    return readQueue().filter(operation =>
      operation.userId === currentUserId
      && ['conflict', 'permanent', 'retryable', 'pending'].includes(operation.state)
    );
  }

  function getSyncOperations() {
    return readQueue().filter(operation => operation.userId === currentUserId);
  }

  function retrySyncOperation(operationId) {
    const queue = readQueue();
    const operation = queue.find(item => item.id === operationId && item.userId === currentUserId);
    if (!operation || !['retryable', 'permanent'].includes(operation.state)) return false;
    operation.state = 'pending';
    operation.attempts = 0;
    operation.updatedAt = new Date().toISOString();
    delete operation.error;
    writeQueue(queue);
    flushSyncQueue();
    return true;
  }

  function discardSyncOperation(operationId) {
    const queue = readQueue();
    const next = queue.filter(item => !(item.id === operationId && item.userId === currentUserId));
    if (next.length === queue.length) return false;
    writeQueue(next);
    return true;
  }

  function discardSyncOperations(states = ['conflict', 'permanent']) {
    const allowed = new Set(states);
    const queue = readQueue();
    const next = queue.filter(item => item.userId !== currentUserId || !allowed.has(item.state));
    writeQueue(next);
    return queue.length - next.length;
  }

  function cleanupSyncQueue() {
    let beforeRaw = [];
    try { beforeRaw = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]'); } catch (_) {}
    const before = readQueue();
    const completedCutoff = Date.now() - QUEUE_RETENTION_MS;
    const next = before.filter(operation => {
      if (operation.userId !== currentUserId) return true;
      if (RETRYABLE_STATES.has(operation.state) || operation.state === 'syncing') return true;
      if (!operation.updatedAt) return false;
      return Date.parse(operation.updatedAt) >= completedCutoff;
    });
    const beforeCurrentCount = beforeRaw.filter(operation => operation.userId === currentUserId).length;
    const afterCurrentCount = next.filter(operation => operation.userId === currentUserId).length;
    const removed = beforeCurrentCount - afterCurrentCount;
    if (next.length !== before.length) writeQueue(next);
    if (removed) {
      Scholaris.events?.emit('sync-queue-cleaned', {
        removed,
        reason: 'retention'
      });
    }
    return removed;
  }

  function getQueueRetentionInfo() {
    const operations = readQueue().filter(operation => operation.userId === currentUserId);
    const failed = operations.filter(operation =>
      ['conflict', 'permanent'].includes(operation.state)
    );
    const expiring = failed.map(operation => {
      const expiresAt = new Date(
        Date.parse(operation.updatedAt || operation.createdAt) + QUEUE_RETENTION_MS
      );
      return {
        id: operation.id,
        expiresAt: expiresAt.toISOString(),
        daysRemaining: Math.max(0, Math.ceil((expiresAt.getTime() - Date.now()) / 86400000))
      };
    });
    return {
      count: operations.length,
      max: MAX_QUEUE_OPERATIONS,
      atLimit: operations.length >= MAX_QUEUE_OPERATIONS,
      retentionDays: QUEUE_RETENTION_MS / 86400000,
      expiring
    };
  }

  async function getAssignment(id) {
    return request(`/assignments/${id}`);
  }

  async function resolveAssignmentConflict(operationId, strategy, localTask, expectedVersion) {
    const operation = readQueue().find(item =>
      item.id === operationId
      && item.userId === currentUserId
      && item.state === 'conflict'
    );
    if (!operation) throw new Error('Assignment conflict is no longer available.');

    const assignmentId = Number(operation.path.match(/^\/assignments\/(\d+)$/)?.[1]);
    if (!Number.isInteger(assignmentId)) throw new Error('Assignment conflict has an invalid path.');
    const serverAssignment = await getAssignment(assignmentId);
    if (strategy === 'server-wins') {
      writeQueue(readQueue().filter(item => item.id !== operationId));
      return serverAssignment;
    }

    if (!['client-wins', 'merge'].includes(strategy)) {
      throw new Error('Unknown assignment conflict resolution strategy.');
    }
    if (expectedVersion !== undefined && serverAssignment.version !== expectedVersion) {
      throw new Error('Assignment changed again. Review the latest server version before resolving.');
    }
    const queuedChanges = JSON.parse(operation.body || '{}');
    const changes = strategy === 'merge'
      ? queuedChanges
      : {
          title: localTask?.title ?? serverAssignment.title,
          due_date: localTask?.due !== undefined ? (localTask.due || null) : serverAssignment.due_date,
          priority: localTask?.priority || serverAssignment.priority,
          priority_mode: localTask?.priorityMode || serverAssignment.priority_mode,
          status: queuedChanges.status || (localTask?.submitted
            ? 'submitted'
            : localTask?.done
              ? 'completed'
              : localTask?.status === 'in_progress'
                ? 'in_progress'
                : (localTask ? 'pending' : (serverAssignment.status || 'pending')))
        };
    const updated = await request(operation.path, {
      method: 'PATCH',
      headers: operation.headers || {},
      body: JSON.stringify({ ...changes, version: serverAssignment.version }),
      skipQueue: true
    });
    writeQueue(readQueue().filter(item => item.id !== operationId));
    return updated;
  }

  function saveSession(data) {
    authenticated = true;
    currentUserId = data.user?.id || null;
    ScholarisStateApi?.set('authenticated', true);
    if (data.user) localStorage.setItem(USER_KEY, JSON.stringify(data.user));
    Scholaris.events?.emit('auth-changed');
  }

  function clearSession() {
    authenticated = false;
    currentUserId = null;
    ScholarisStateApi?.set('authenticated', false);
    localStorage.removeItem('scholaris_api_token');
    localStorage.removeItem(USER_KEY);
    Scholaris.events?.emit('auth-changed');
  }

  async function login(email, password) {
    const body = new URLSearchParams({ username: email, password });
    const data = await request('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body
    });
    saveSession(data);
    await getOrCreateDefaultCourse();
    return data;
  }

  async function register(username, email, password) {
    const data = await request('/auth/register', {
      method: 'POST',
      body: JSON.stringify({ username, email, name: username, password })
    });
	await login(email, password);
    return data;
  }

  async function checkSession() {
    try {
      const user = await request('/auth/me');
      saveSession({ user });
    } catch (_) {
      clearSession();
    }
  }

  async function getAssignments() {
    const page = await request('/assignments');
    return page.items;
  }

  async function getCourses() {
    const page = await request('/courses?page_size=100');
    ScholarisStateApi?.set('courses', page.items);
    return page.items;
  }

  async function getAcademicRecords() {
    return request('/cgpa/records');
  }

  async function getStudySessions() {
    const page = await request('/study/sessions?page_size=100');
    return page.items;
  }

  async function createStudySession(session) {
    return request('/study/sessions', { method: 'POST', body: JSON.stringify(session) });
  }

  async function getStudyStats() {
    return request('/study/stats');
  }

  async function getStudySuggestions() {
    return request('/study/suggestions');
  }

  async function getAttendance() {
    const page = await request('/attendance?page_size=100');
    return page.items;
  }

  async function getAttendancePredictions(courseId = null) {
    const query = courseId ? `?course_id=${encodeURIComponent(courseId)}` : '';
    return request(`/attendance/stats/predictions${query}`);
  }

  async function getAttendanceSubjectStats() {
    const page = await request('/attendance/stats/subjects?page_size=100');
    return page.items;
  }

  async function createAttendance(record) {
    return request('/attendance', { method: 'POST', body: JSON.stringify(record) });
  }

  async function updateAttendance(id, changes) {
    return request(`/attendance/${id}`, { method: 'PATCH', body: JSON.stringify(changes) });
  }

  async function deleteAttendance(id) {
    return request(`/attendance/${id}`, { method: 'DELETE' });
  }

  async function getDashboard() {
    return request('/dashboard');
  }

  async function getStudyGoal() {
    return request('/study/goal');
  }

  async function updateStudyGoal(minutes) {
    return request('/study/goal', { method: 'PATCH', body: JSON.stringify({ weekly_study_goal_minutes: minutes }) });
  }

  async function createAcademicSemester(semester) {
    return request('/cgpa/semesters', { method: 'POST', body: JSON.stringify(semester) });
  }

  async function createAcademicCourse(semesterId, course) {
    return request(`/cgpa/semesters/${semesterId}/courses`, { method: 'POST', body: JSON.stringify(course) });
  }

  async function updateAcademicCourse(courseId, changes) {
    return request(`/cgpa/courses/${courseId}`, { method: 'PATCH', body: JSON.stringify(changes) });
  }

  async function deleteAcademicCourse(courseId) {
    return request(`/cgpa/courses/${courseId}`, { method: 'DELETE' });
  }

  async function deleteAcademicSemester(semesterId) {
    return request(`/cgpa/semesters/${semesterId}`, { method: 'DELETE' });
  }

  async function calculateTargetCgpa(data) {
    return request('/cgpa/target', { method: 'POST', body: JSON.stringify(data) });
  }

  async function getTimetable() {
    const page = await request('/timetable?page_size=100');
    return page.items;
  }

  async function getOrCreateCourse(name) {
    const courses = await getCourses();
    const existing = courses.find(course => course.name.toLowerCase() === name.trim().toLowerCase());
    if (existing) return existing;
    const code = name.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 20) || 'CLASS';
    return request('/courses', {
      method: 'POST',
      body: JSON.stringify({ name: name.trim(), code, credits: 0 })
    });
  }

  async function createTimetableEntry(entry) {
    return request('/timetable', { method: 'POST', body: JSON.stringify(entry) });
  }

  async function updateTimetableEntry(id, changes) {
    return request(`/timetable/${id}`, { method: 'PATCH', body: JSON.stringify(changes) });
  }

  async function deleteTimetableEntry(id) {
    return request(`/timetable/${id}`, { method: 'DELETE' });
  }

  async function getTimetableGaps(params = '') {
    return request(`/timetable/gaps${params}`);
  }

  async function duplicateTimetableWeek(targetSemesterId = null) {
    return request('/timetable/duplicate-week', {
      method: 'POST',
      body: JSON.stringify({ target_semester_id: targetSemesterId })
    });
  }

  async function getOrCreateDefaultCourse() {
    const courses = await getCourses();
    if (courses && courses.length) {
      localStorage.setItem('scholaris_default_course_id', String(courses[0].id));
      return courses[0];
    }
    const course = await request('/courses', {
      method: 'POST',
      body: JSON.stringify({ name: 'General', code: 'GEN', credits: 0 })
    });
    localStorage.setItem('scholaris_default_course_id', String(course.id));
    return course;
  }

  async function createAssignment(task) {
    const idempotencyKey = task.operationId || (task.operationId = createId('op'));
    if (isOffline()) {
      const courseId = Number(localStorage.getItem('scholaris_default_course_id')) || 1;
      const body = JSON.stringify({
        title: task.title,
        due_date: task.due || null,
        priority: task.priority || 'medium',
        priority_mode: task.priorityMode || 'manual',
        course_id: courseId
      });
      const headers = { 'X-Idempotency-Key': idempotencyKey };
      const operation = enqueueOperation('/assignments', {
        method: 'POST',
        headers,
        body,
        operation: `Create assignment: ${task.title}`
      });
      if (!operation) {
        const queueError = new Error(`The local change queue is full (${MAX_QUEUE_OPERATIONS} operations). Open Pending Changes and resolve or discard work before saving another change.`);
        queueError.queueFull = true;
        queueError.syncState = 'queue-full';
        throw queueError;
      }
      const queuedError = new Error(`Saved offline and queued for synchronization (${operation.id}).`);
      queuedError.queued = true;
      queuedError.operationId = operation.id;
      queuedError.syncState = 'retryable';
      throw queuedError;
    }
    const course = isOffline()
      ? { id: Number(localStorage.getItem('scholaris_default_course_id')) || 1 }
      : await getOrCreateDefaultCourse();
    return request('/assignments', {
      method: 'POST',
      headers: { 'X-Idempotency-Key': idempotencyKey },
      body: JSON.stringify({
        title: task.title,
        due_date: task.due || null,
        priority: task.priority || 'medium',
        priority_mode: task.priorityMode || 'manual',
        course_id: course.id
      })
    });
  }

  async function updateAssignment(id, changes) {
    return request(`/assignments/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(changes)
    });
  }

  async function deleteAssignment(id) {
    return request(`/assignments/${id}`, { method: 'DELETE' });
  }

  Scholaris.api = {
    API_BASE,
    checkSession,
    clearSession,
    createAssignment,
    createAcademicCourse,
    createAcademicSemester,
    deleteAcademicCourse,
    deleteAcademicSemester,
    createStudySession,
    calculateTargetCgpa,
    createTimetableEntry,
    deleteAssignment,
    deleteTimetableEntry,
    duplicateTimetableWeek,
    getCourses,
    getAssignments,
    getAcademicRecords,
    getAttendance,
    getAttendancePredictions,
    getAttendanceSubjectStats,
    getDashboard,
    getStudyGoal,
    getStudySessions,
    getStudyStats,
    getStudySuggestions,
    getOrCreateCourse,
    getTimetable,
    getTimetableGaps,
    isAuthenticated,
    getSyncState,
    getSyncConflicts,
    getSyncReviewOperations,
    getSyncOperations,
    retrySyncOperation,
    discardSyncOperation,
    discardSyncOperations,
    cleanupSyncQueue,
    getQueueRetentionInfo,
    getAssignment,
    resolveAssignmentConflict,
    flushSyncQueue,
    resolveSyncConflict,
    login,
    register,
    token,
    updateAssignment,
    updateAcademicCourse,
    updateAttendance,
    updateStudyGoal,
    deleteAttendance,
    updateTimetableEntry
  };
  window.ScholarisApi = Scholaris.api;

  function setAuthStatus(message, authenticated) {
    const status = document.getElementById('api-auth-status');
    const email = document.getElementById('api-auth-email');
    const username = document.getElementById('api-auth-username');
    const password = document.getElementById('api-auth-password');
    const loginButton = document.getElementById('api-login-btn');
    const registerButton = document.getElementById('api-register-btn');
    const logoutButton = document.getElementById('api-logout-btn');
    if (!status) return;
    const sync = getSyncState();
    const syncLabel = sync.status === 'syncing'
      ? ' · Syncing…'
      : sync.pending
        ? ` · ${sync.pending} pending`
        : sync.status === 'permanent'
          ? ' · Action required'
          : sync.failed
            ? ' · Conflict needs review'
            : '';
    status.textContent = `${message}${syncLabel}`;
    email.hidden = authenticated;
    username.hidden = authenticated;
    password.hidden = authenticated;
    loginButton.hidden = authenticated;
    registerButton.hidden = authenticated;
    logoutButton.hidden = !authenticated;
  }

  function setSyncStatus() {
    const status = document.getElementById('sync-status');
    if (!status) return;
    const sync = getSyncState();
    let state = 'synced';
    let message = 'Synced';
    if (!isAuthenticated() && sync.status === 'synced') {
      state = 'local';
      message = 'Saved locally';
    } else if (!navigator.onLine) {
      state = 'offline';
      message = sync.pending ? 'Offline - Changes saved locally' : 'Offline mode';
    } else if (sync.status === 'syncing') {
      state = 'syncing';
      message = 'Syncing...';
    } else if (sync.status === 'conflict') {
      state = 'conflict';
      message = 'Sync conflict - Needs attention';
    } else if (sync.status === 'permanent') {
      state = 'conflict';
      message = 'Sync failed - Action required';
    } else if (sync.pending) {
      state = 'local';
      message = 'Saved locally - Waiting for connection';
    }
    status.className = `sync-status sync-status-${state}`;
    status.textContent = message;
  }

  async function handleAuth(action) {
    const email = document.getElementById('api-auth-email').value.trim();
    const username = document.getElementById('api-auth-username').value.trim();
    const password = document.getElementById('api-auth-password').value;
    const identifier = email || username;
    if (!identifier || password.length < 12) {
      Scholaris.utils.toast?.('Enter an email or username and a password of at least 12 characters with upper/lowercase, a number, and a symbol.', 'error');
      return;
    }
    setAuthStatus('Connecting...', false);
    try {
      if (action === 'register') {
        if (!email || !username) {
          Scholaris.utils.toast?.('Enter an email and username to register.', 'error');
          return;
        }
        await register(username, email, password);
      } else await login(identifier, password);
      setAuthStatus(`Connected as ${identifier}`, true);
      Scholaris.utils.toast?.('Backend account connected.');
    } catch (error) {
      setAuthStatus('Offline mode', false);
      Scholaris.utils.toast?.(error.message, 'error');
    }
  }

  document.getElementById('api-login-btn')?.addEventListener('click', () => handleAuth('login'));
  document.getElementById('api-register-btn')?.addEventListener('click', () => handleAuth('register'));
  document.getElementById('api-logout-btn')?.addEventListener('click', () => {
    request('/auth/logout', { method: 'POST' }).catch(() => {}).finally(() => {
      clearSession();
      setAuthStatus('Offline mode', false);
      Scholaris.utils.toast?.('Disconnected from backend.');
    });
  });

  Scholaris.events?.on('auth-changed', () => {
    setAuthStatus(isAuthenticated() ? 'Backend connected' : 'Offline mode', isAuthenticated());
    Scholaris.events?.emit('sync-requested');
    flushSyncQueue();
  });

  window.addEventListener('online', () => {
    forcedOffline = false;
    flushSyncQueue();
  });
  window.addEventListener('online', setSyncStatus);
  window.addEventListener('offline', () => {
    forcedOffline = true;
    setSyncStatus();
  });
  Scholaris.events?.on('sync-state-changed', () => {
    setAuthStatus(isAuthenticated() ? 'Backend connected' : 'Offline mode', isAuthenticated());
    setSyncStatus();
  });
  setInterval(flushSyncQueue, 30000);

  setAuthStatus('Checking session...', false);
  setSyncStatus();
  checkSession();
})();