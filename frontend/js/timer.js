// timer.js — Focus timer: 25 min focus / 5 min break with SVG ring

(function () {
  const CIRCUMFERENCE = 2 * Math.PI * 54; // matches r="54" in SVG

  const focusInput = document.getElementById('focus-input');
  const breakInput = document.getElementById('break-input');

  function getFocusMins() { return parseInt(focusInput?.value, 10) || 25; }
  function getBreakMins() { return parseInt(breakInput?.value, 10) || 5; }

  const display = document.getElementById('timer-display');
  const modeLabel = document.getElementById('timer-mode');
  const startBtn = document.getElementById('timer-start');
  const resetBtn = document.getElementById('timer-reset');
  const ring = document.getElementById('timer-ring');

  if (!display) return;

  let totalSeconds = getFocusMins() * 60;
  let remaining = totalSeconds;
  let elapsedFocusSeconds = 0;
  let interval = null;
  let running = false;
  let isFocus = true;

  function formatTime(secs) {
    return Scholaris.utils.business.formatTimerSeconds(secs);
  }

  function updateDisplay() {
    display.textContent = formatTime(remaining);
    const progress = remaining / totalSeconds;
    ring.style.strokeDashoffset = CIRCUMFERENCE * (1 - progress);
    ring.classList.toggle('timer-ring-break', !isFocus);
    // Update page title for background tabs
    document.title = `${formatTime(remaining)} — ${isFocus ? 'Focus' : 'Break'} | Scholaris`;
  }

  function notifyPhaseEnd(title, body) {
    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        new Notification(title, { body });
      } catch (e) {
        console.warn('Browser notification error:', e);
      }
    }
  }

  function requestNotificationPermission() {
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
  }

  function setPhase(focus) {
    isFocus = focus;
    if (isFocus) elapsedFocusSeconds = 0;
    totalSeconds = (isFocus ? getFocusMins() : getBreakMins()) * 60;
    remaining = totalSeconds;
    modeLabel.textContent = isFocus ? '🎯 Focus Session' : '☕ Break Time';
    startBtn.innerHTML = '<i class="ph ph-play"></i> Start';
    updateDisplay();
  }

  function startTimer() {
    if (running) return;
    requestNotificationPermission();
    running = true;
    startBtn.innerHTML = '<i class="ph ph-pause"></i> Pause';
    interval = setInterval(() => {
      remaining--;
      if (isFocus) elapsedFocusSeconds++;
      updateDisplay();
      if (remaining <= 0) {
        clearInterval(interval);
        running = false;
        if (isFocus) {
          lastSessionDuration = Math.max(1, Math.round(elapsedFocusSeconds / 60));
          notifyPhaseEnd('Focus session complete! 🎯', 'Great job! Take a well-deserved break or record your task.');
          showModal();
        } else {
          notifyPhaseEnd('Break time over! ☕', 'Ready to start another focus session?');
          setPhase(!isFocus); // auto-switch phase back to focus
        }
      }
    }, 1000);
  }

  function pauseTimer() {
    clearInterval(interval);
    running = false;
    startBtn.innerHTML = '<i class="ph ph-play"></i> Resume';
  }

  /* ── Session History ── */
  const Scholaris = window.Scholaris;
  const { escapeHtml } = window.ScholarisUtils;
  const ScholarisStateApi = window.ScholarisStateApi;
  const state = Scholaris.state;
  const ScholarisApi = window.ScholarisApi;
  const historyList = document.getElementById('session-history-list');
  const modalOverlay = document.getElementById('session-modal-overlay');
  const taskInput = document.getElementById('session-task-input');
  const saveBtn = document.getElementById('session-save-btn');
  const skipBtn = document.getElementById('session-skip-btn');
  const courseSelect = document.getElementById('session-course-select');
  const assignmentSelect = document.getElementById('session-assignment-select');
  const sessionHistory = { items: null };
  let lastSessionDuration = 0;

  function loadHistory() {
    return state.studySessions;
  }

  function saveHistory(history) {
    ScholarisStateApi.set('studySessions', history, { persist: true });
    renderHistory();
  }

  function renderHistory() {
    if (!historyList) return;
    try {
      const history = sessionHistory.items || loadHistory();
      if (history.length === 0) {
        historyList.innerHTML = Scholaris.utils.states.empty(
          'ph ph-clock-countdown',
          'No sessions recorded yet',
          'Complete your first focus session to see it here.'
        );
        return;
      }
      historyList.innerHTML = history.slice().reverse().map(h => {
        const date = new Date(h.date || h.start_time);
        const timeStr = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const dateStr = date.toLocaleDateString([], { month: 'short', day: 'numeric' });
        return `
          <li class="mock-list-item session-history-item">
            <div class="session-history-heading">
              <span class="session-history-task">${h.task ? escapeHtml(h.task) : 'Focus Session'}</span>
              <span class="badge badge-blue">${escapeHtml(h.duration)} min</span>
            </div>
            <span class="session-history-date"><i class="ph ph-calendar"></i> ${dateStr}, ${timeStr}</span>
          </li>
        `;
      }).join('');
    } catch (e) {
      console.error('Session history render error:', e);
      historyList.innerHTML = Scholaris.utils.states.error(
        "Couldn't load session history.",
        'timer-retry-btn'
      );
      document.getElementById('timer-retry-btn')?.addEventListener('click', renderHistory);
    }
  }

  // Expose for retry button
  Scholaris.utils.render = Scholaris.utils.render || {};
  Scholaris.utils.render.timerHistory = renderHistory;

  function showModal() {
    modalOverlay.classList.remove('hidden');
    taskInput.value = '';
    taskInput.focus();
    loadSessionContext();
  }

  function hideModal() {
    modalOverlay.classList.add('hidden');
    setPhase(!isFocus); // switch phase to break
  }

  async function loadSessionContext() {
    if (!ScholarisApi?.isAuthenticated()) return;
    try {
      const [courses, assignments] = await Promise.all([
        ScholarisApi.getCourses(),
        ScholarisApi.getAssignments()
      ]);
      const populateSelect = (select, items, label) => {
        select.replaceChildren();
        const emptyOption = document.createElement('option');
        emptyOption.value = '';
        emptyOption.textContent = label;
        select.appendChild(emptyOption);
        items.forEach(item => {
          const option = document.createElement('option');
          option.value = item.id;
          option.textContent = item.name || item.title;
          select.appendChild(option);
        });
      };
      populateSelect(courseSelect, courses, 'No course association');
      populateSelect(assignmentSelect, assignments.filter(task => !task.is_completed), 'No assignment association');
    } catch (error) {
      console.warn('Could not load study context:', error.message);
    }
  }

  async function syncStudyData() {
    if (!ScholarisApi?.isAuthenticated()) return;
    try {
      const [sessions, stats, suggestions] = await Promise.all([
        ScholarisApi.getStudySessions(),
        ScholarisApi.getStudyStats(),
        ScholarisApi.getStudySuggestions()
      ]);
      sessionHistory.items = sessions.map(session => ({ ...session, date: session.start_time, duration: Math.round(session.duration / 60), task: '' }));
      ScholarisStateApi.set('studySessions', sessionHistory.items, { persist: true });
      renderHistory();
      const dailyEl = document.getElementById('study-daily-stat');
      if (dailyEl) dailyEl.textContent = `${stats.daily} min`;
      const weeklyEl = document.getElementById('study-weekly-stat');
      if (weeklyEl) weeklyEl.textContent = `${stats.weekly} min`;
      const monthlyEl = document.getElementById('study-monthly-stat');
      if (monthlyEl) monthlyEl.textContent = `${stats.monthly} min`;
      const streakEl = document.getElementById('study-streak-stat');
      if (streakEl) streakEl.textContent = `${stats.streak_days} days`;
      const goalEl = document.getElementById('study-goal-stat');
      if (goalEl) goalEl.textContent = `Weekly goal: ${stats.goal_progress_minutes} / ${stats.goal_minutes} minutes`;
      const suggestionsEl = document.getElementById('study-suggestions-list');
      if (suggestionsEl) {
        suggestionsEl.innerHTML = suggestions.length
          ? suggestions.map(item => `<li class="mock-list-item"><strong>${escapeHtml(item.title)}</strong><span class="text-secondary">${escapeHtml(item.reason)} · ${escapeHtml(item.duration_minutes)} min</span></li>`).join('')
          : '<li class="mock-list-item empty-state">No urgent study recommendations.</li>';
      }
      Scholaris.events?.emit('study-updated');
    } catch (error) {
      console.warn('Could not load study analytics:', error.message);
    }
  }

  async function saveSession(taskName) {
    if (ScholarisApi?.isAuthenticated()) {
      try {
        await ScholarisApi.createStudySession({
          start_time: new Date(Date.now() - lastSessionDuration * 60000).toISOString(),
          duration: lastSessionDuration * 60,
          course_id: courseSelect.value ? Number(courseSelect.value) : null,
          assignment_id: assignmentSelect.value ? Number(assignmentSelect.value) : null
        });
        await syncStudyData();
        return;
      } catch (error) {
        Scholaris.utils.toast?.(`Backend save failed: ${error.message}`, 'error');
      }
    }
    const history = loadHistory();
    history.push({ duration: lastSessionDuration, task: taskName, date: new Date().toISOString() });
    saveHistory(history);
  }

  saveBtn?.addEventListener('click', async () => {
    await saveSession(taskInput.value.trim());
    hideModal();
  });

  skipBtn?.addEventListener('click', async () => {
    await saveSession('');
    hideModal();
  });

  taskInput?.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      saveSession(taskInput.value.trim());
      hideModal();
    }
  });

  /* ── Timer Controls ── */
  startBtn?.addEventListener('click', () => {
    if (running) {
      pauseTimer();
    } else {
      startTimer();
    }
  });

  resetBtn?.addEventListener('click', () => {
    clearInterval(interval);
    running = false;
    setPhase(true);
    startBtn.innerHTML = '<i class="ph ph-play"></i> Start Focus';
    document.title = 'Scholaris — College Personal Assistant';
  });

  focusInput?.addEventListener('change', () => {
    if (!running && isFocus) setPhase(true);
  });
  breakInput?.addEventListener('change', () => {
    if (!running && !isFocus) setPhase(false);
  });

  // Initial render
  updateDisplay();
  renderHistory();
  syncStudyData();
  Scholaris.events?.on('auth-changed', syncStudyData);
})();
