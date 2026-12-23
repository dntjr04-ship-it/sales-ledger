// =========================================================
// 🔥 Firebase Google 로그인 + 권한 관리 + 실시간 클라우드 자동 동기화
// 최고 관리자: dntjr04@gmail.com
// =========================================================
(function () {
  const firebaseConfig = {
    apiKey: "AIzaSyCadBh8xrpujGUlbQ_BSEHUZTgSSDWZpQ4",
    authDomain: "sales-ledger-2cc8f.firebaseapp.com",
    projectId: "sales-ledger-2cc8f",
    storageBucket: "sales-ledger-2cc8f.firebasestorage.app",
    messagingSenderId: "550033888853",
    appId: "1:550033888853:web:7a22cdb226ca1c36c426dc"
  };

  const SUPER_ADMIN_EMAIL = 'dntjr04@gmail.com';
  const ORDER_CHUNK_SIZE = 400;
  const MY_SESSION_ID = 'sess_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);

  const RADAR_SYNC_KEYS = [
    'RADAR_FAVORITES',
    'RADAR_USER_DANAWA_PRICES',
    'RADAR_USER_GMARKET_PRICES',
    'RADAR_USER_NAVER_PRICES',
    'RADAR_USER_KEYWORDS',
    'RADAR_USER_DANAWA_URLS'
  ];

  let auth = null;
  let db = null;
  let currentFirebaseUser = null;
  let currentUserRecord = null; // { email, name, role: 'admin'|'editor'|'viewer', status: 'active'|'blocked' }
  let metaUnsubscribe = null;
  let syncDebounceTimer = null;
  let isApplyingRemoteSnapshot = false;
  let isCloudInitialized = false;
  let isPushingCloud = false;
  let pendingPushAfterCurrent = false;
  let lastAppliedRevision = 0;
  let lastKnownChunkCount = 0;

  // ---------------------------------------------------------
  // 유틸리티
  // ---------------------------------------------------------
  function normalizeEmail(email) {
    return String(email || '').trim().toLowerCase();
  }

  function escapeHtmlSafe(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatNowTime() {
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }

  function sanitizeForFirestore(value) {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch (e) {
      return value;
    }
  }

  function showCloudToast(message, type = 'info') {
    if (typeof window.showRadarToast === 'function') {
      window.showRadarToast(message, type);
      return;
    }
    const container = document.getElementById('radarToastContainer');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `radar-toast ${type}`;
    toast.style.cssText = 'background:#1e293b;color:#fff;padding:12px 16px;border-radius:10px;font-size:13px;font-weight:600;box-shadow:0 8px 24px rgba(15,23,42,0.22);margin-top:8px;max-width:360px;';
    if (type === 'success') toast.style.background = '#059669';
    if (type === 'error') toast.style.background = '#dc2626';
    if (type === 'warning') toast.style.background = '#d97706';
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transition = 'opacity 0.3s';
      setTimeout(() => toast.remove(), 320);
    }, 3600);
  }

  function setSyncStatus(state, text) {
    const el = document.getElementById('cloudSyncStatus');
    if (!el) return;
    el.className = 'cloud-sync-pill ' + state;
    el.textContent = text;
  }

  function roleLabel(role) {
    if (role === 'admin') return '관리자';
    if (role === 'editor') return '편집자';
    if (role === 'viewer') return '조회 전용';
    return '미승인';
  }

  function isReadOnlyViewer() {
    return !!(currentUserRecord && currentUserRecord.role === 'viewer');
  }

  function getCurrentUserRole() {
    return currentUserRecord ? currentUserRecord.role : null;
  }

  // ---------------------------------------------------------
  // 게이트 UI 제어 (로그인 / 로딩 / 승인대기 / 규칙안내)
  // ---------------------------------------------------------
  function showAuthGate(mode, opts = {}) {
    const overlay = document.getElementById('authGateOverlay');
    if (!overlay) return;
    overlay.style.display = 'flex';
    document.body.classList.add('auth-locked');

    const loadingBox = document.getElementById('authGateLoading');
    const loginBox = document.getElementById('authGateLogin');
    const pendingBox = document.getElementById('authGatePending');
    const rulesBox = document.getElementById('authGateRulesHelp');

    if (loadingBox) loadingBox.style.display = mode === 'loading' ? 'block' : 'none';
    if (loginBox) loginBox.style.display = mode === 'login' ? 'block' : 'none';
    if (pendingBox) pendingBox.style.display = mode === 'pending' ? 'block' : 'none';
    if (rulesBox) rulesBox.style.display = mode === 'rules' ? 'block' : 'none';

    if (mode === 'loading' && opts.message) {
      const msgEl = document.getElementById('authGateLoadingText');
      if (msgEl) msgEl.textContent = opts.message;
    }

    if (mode === 'login') {
      const errEl = document.getElementById('authGateLoginError');
      if (errEl) {
        if (opts.error) {
          errEl.textContent = opts.error;
          errEl.style.display = 'block';
        } else {
          errEl.style.display = 'none';
        }
      }
    }

    if (mode === 'pending') {
      const titleEl = document.getElementById('authPendingTitle');
      const descEl = document.getElementById('authPendingDesc');
      const emailEl = document.getElementById('authPendingEmail');
      if (titleEl) titleEl.textContent = opts.blocked ? '접근이 제한된 계정이에요' : '관리자 승인을 기다리고 있어요';
      if (descEl) {
        descEl.textContent = opts.blocked
          ? '관리자에 의해 사용이 일시 중지된 계정입니다. 관리자에게 문의해 주세요.'
          : '승인 요청이 자동으로 전달되었습니다. 대표 관리자님이 [권한 관리]에서 이메일을 승인해 주시면 바로 입장할 수 있어요.';
      }
      if (emailEl) emailEl.textContent = opts.email || '';
    }
  }

  function hideAuthGate() {
    const overlay = document.getElementById('authGateOverlay');
    if (overlay) overlay.style.display = 'none';
    document.body.classList.remove('auth-locked');
  }

  function updateSidebarUserUI(user, record) {
    const avatarEl = document.getElementById('userAvatar');
    const nameEl = document.getElementById('userName');
    const emailEl = document.getElementById('userEmail');
    const badgeEl = document.getElementById('userRoleBadge');
    const mobileBadge = document.querySelector('.mobile-user .badge');
    const adminBtn = document.getElementById('btnOpenAdminUsers');
    const authBtnText = document.getElementById('authBtnText');
    const viewerBanner = document.getElementById('viewerModeBanner');

    const displayName = (record && record.name) || (user && user.displayName) || '사용자';
    const email = normalizeEmail(user && user.email);
    const role = (record && record.role) || 'viewer';

    if (nameEl) nameEl.textContent = displayName;
    if (emailEl) emailEl.textContent = email;

    if (avatarEl) {
      if (user && user.photoURL) {
        avatarEl.innerHTML = `<img src="${escapeHtmlSafe(user.photoURL)}" alt="프로필" style="width:100%;height:100%;object-fit:cover;border-radius:50%;">`;
      } else {
        avatarEl.textContent = displayName.charAt(0).toUpperCase();
      }
    }

    const badgeText = email === SUPER_ADMIN_EMAIL ? '최고 관리자' : roleLabel(role);
    if (badgeEl) {
      badgeEl.textContent = badgeText;
      badgeEl.className = 'badge ' + (role === 'admin' ? 'admin-badge' : (role === 'editor' ? 'editor-badge' : 'viewer-badge'));
    }
    if (mobileBadge) {
      mobileBadge.textContent = badgeText;
    }

    if (adminBtn) {
      adminBtn.style.display = role === 'admin' ? 'flex' : 'none';
    }

    if (authBtnText) {
      authBtnText.textContent = '로그아웃';
    }

    if (viewerBanner) {
      viewerBanner.style.display = role === 'viewer' ? 'flex' : 'none';
    }
    document.body.classList.toggle('role-viewer', role === 'viewer');

    // AppState.currentUser도 실제 정보로 동기화
    if (window.AppState) {
      window.AppState.currentUser = {
        name: displayName,
        email: email,
        role: role.toUpperCase(),
        avatar: displayName.charAt(0).toUpperCase()
      };
    }

    if (window.feather) feather.replace();
  }

  // ---------------------------------------------------------
  // 로컬 데이터 <-> 클라우드 스냅샷 변환
  // ---------------------------------------------------------
  function hasMeaningfulLocalData() {
    if (!window.AppState) return false;
    const hasSettlements = window.AppState.marketSettlements && Object.keys(window.AppState.marketSettlements).length > 0;
    const hasCustomCards = Array.isArray(window.AppState.cardSettings) && (
      window.AppState.cardSettings.length > 2 ||
      window.AppState.cardSettings.some((c) => c && c.id !== 'card_kb_a' && c.id !== 'card_samsung_a')
    );
    return (
      (Array.isArray(window.AppState.rawOrders) && window.AppState.rawOrders.length > 0) ||
      (Array.isArray(window.AppState.bankAccounts) && window.AppState.bankAccounts.length > 0) ||
      (Array.isArray(window.AppState.customExpenses) && window.AppState.customExpenses.length > 0) ||
      (Array.isArray(window.AppState.customAssets) && window.AppState.customAssets.length > 0) ||
      (Array.isArray(window.AppState.bankTransactions) && window.AppState.bankTransactions.length > 0) ||
      hasSettlements ||
      hasCustomCards
    );
  }

  function readLocalRadarCustom() {
    const out = {};
    RADAR_SYNC_KEYS.forEach((key) => {
      try {
        const raw = localStorage.getItem(key);
        if (raw !== null) out[key] = raw;
      } catch (e) { /* ignore */ }
    });
    return out;
  }

  function applyLocalRadarCustom(radarCustom) {
    if (!radarCustom || typeof radarCustom !== 'object') return;
    let changed = false;
    RADAR_SYNC_KEYS.forEach((key) => {
      if (typeof radarCustom[key] === 'string') {
        try {
          if (localStorage.getItem(key) !== radarCustom[key]) {
            localStorage.setItem(key, radarCustom[key]);
            changed = true;
          }
        } catch (e) { /* ignore */ }
      }
    });
    if (changed && typeof window.renderSourcingRadar === 'function') {
      try { window.renderSourcingRadar(); } catch (e) { /* ignore */ }
    }
  }

  function applyCloudStateToApp(meta, orders) {
    if (!window.AppState) return;
    isApplyingRemoteSnapshot = true;
    try {
      window.AppState.rawOrders = Array.isArray(orders) ? orders : [];
      if (Array.isArray(meta.bankAccounts)) window.AppState.bankAccounts = meta.bankAccounts;
      if (Array.isArray(meta.marketSettlements)) window.AppState.marketSettlements = meta.marketSettlements;
      if (Array.isArray(meta.cardSettings)) window.AppState.cardSettings = meta.cardSettings;
      if (Array.isArray(meta.bankTransactions)) window.AppState.bankTransactions = meta.bankTransactions;
      if (Array.isArray(meta.customExpenses)) window.AppState.customExpenses = meta.customExpenses;
      if (Array.isArray(meta.customAssets)) window.AppState.customAssets = meta.customAssets;
      if (meta.inventoryUnitCosts && typeof meta.inventoryUnitCosts === 'object' && !Array.isArray(meta.inventoryUnitCosts)) {
        window.AppState.inventoryUnitCosts = meta.inventoryUnitCosts;
      }
      if (Array.isArray(meta.businesses) && meta.businesses.length > 0) {
        window.AppState.businesses = meta.businesses;
      }
      if (Array.isArray(meta.bizMappingRules)) {
        window.AppState.bizMappingRules = meta.bizMappingRules;
      }
      if (meta.ordersPageSize !== undefined) {
        window.AppState.ordersPageSize = meta.ordersPageSize;
      }

      if (meta.radarCustom) {
        applyLocalRadarCustom(meta.radarCustom);
      }

      // localStorage 캐시도 함께 최신화 (단, 클라우드 재업로드 방지 상태 유지)
      if (typeof window.saveStateToStorage === 'function') {
        window.saveStateToStorage({ skipCloudSync: true });
      }
      if (typeof window.recalculateAllBankBalances === 'function') {
        window.recalculateAllBankBalances();
      }
      if (typeof window.renderBusinessSwitcher === 'function') {
        window.renderBusinessSwitcher();
      }
      if (typeof window.populateBusinessSelects === 'function') {
        window.populateBusinessSelects();
      }
      if (typeof window.populateSelectFilters === 'function') {
        window.populateSelectFilters();
      }
      if (typeof window.renderAll === 'function') {
        window.renderAll();
      }
    } finally {
      isApplyingRemoteSnapshot = false;
    }
  }

  async function fetchAllOrderChunks(expectedCount) {
    const orders = [];
    if (!expectedCount || expectedCount <= 0) {
      // 혹시 메타와 실제 청크 수가 다를 때 대비
      const snap = await db.collection('ledger_orders').get();
      const docs = [];
      snap.forEach((doc) => {
        const d = doc.data() || {};
        docs.push({ idx: typeof d.index === 'number' ? d.index : 0, items: Array.isArray(d.items) ? d.items : [] });
      });
      docs.sort((a, b) => a.idx - b.idx);
      docs.forEach((c) => orders.push(...c.items));
      lastKnownChunkCount = docs.length;
      return orders;
    }

    const promises = [];
    for (let i = 0; i < expectedCount; i++) {
      promises.push(db.collection('ledger_orders').doc(`chunk_${i}`).get());
    }
    const snaps = await Promise.all(promises);
    snaps.forEach((s) => {
      if (s.exists) {
        const d = s.data() || {};
        if (Array.isArray(d.items)) {
          orders.push(...d.items);
        }
      }
    });
    lastKnownChunkCount = expectedCount;
    return orders;
  }

  async function pushStateToCloud(options = {}) {
    if (!db || !currentFirebaseUser || !currentUserRecord) return false;
    if (isReadOnlyViewer()) {
      if (options.manual) {
        showCloudToast('👀 조회 전용 계정은 클라우드에 저장할 수 없어요.', 'warning');
      }
      return false;
    }
    if (isPushingCloud) {
      pendingPushAfterCurrent = true;
      return false;
    }

    isPushingCloud = true;
    setSyncStatus('syncing', '⏳ 클라우드 저장 중...');

    try {
      const orders = Array.isArray(window.AppState && window.AppState.rawOrders)
        ? window.AppState.rawOrders
        : [];
      const totalChunks = Math.ceil(orders.length / ORDER_CHUNK_SIZE);
      const revision = Date.now();

      // Firestore batch 한도(500 ops) 안전 대응: 청크를 200개 단위로 배치 커밋
      let batch = db.batch();
      let opCount = 0;

      const commitIfNeeded = async (force = false) => {
        if ((force && opCount > 0) || opCount >= 200) {
          await batch.commit();
          batch = db.batch();
          opCount = 0;
        }
      };

      for (let i = 0; i < totalChunks; i++) {
        const slice = sanitizeForFirestore(orders.slice(i * ORDER_CHUNK_SIZE, (i + 1) * ORDER_CHUNK_SIZE));
        const ref = db.collection('ledger_orders').doc(`chunk_${i}`);
        batch.set(ref, {
          index: i,
          items: slice,
          revision: revision,
          updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        opCount++;
        await commitIfNeeded(false);
      }

      // 청크 개수가 이전보다 줄었으면 남은 옛날 청크 삭제
      if (lastKnownChunkCount > totalChunks) {
        for (let i = totalChunks; i < lastKnownChunkCount; i++) {
          batch.delete(db.collection('ledger_orders').doc(`chunk_${i}`));
          opCount++;
          await commitIfNeeded(false);
        }
      }

      const metaPayload = sanitizeForFirestore({
        initialized: true,
        revision: revision,
        clientSessionId: MY_SESSION_ID,
        updatedBy: normalizeEmail(currentFirebaseUser.email),
        updatedByName: (currentUserRecord && currentUserRecord.name) || currentFirebaseUser.displayName || '',
        orderCount: orders.length,
        orderChunkCount: totalChunks,
        bankAccounts: (window.AppState && window.AppState.bankAccounts) || [],
        marketSettlements: (window.AppState && window.AppState.marketSettlements) || [],
        cardSettings: (window.AppState && window.AppState.cardSettings) || [],
        bankTransactions: (window.AppState && window.AppState.bankTransactions) || [],
        customExpenses: (window.AppState && window.AppState.customExpenses) || [],
        customAssets: (window.AppState && window.AppState.customAssets) || [],
        inventoryUnitCosts: (window.AppState && window.AppState.inventoryUnitCosts) || {},
        businesses: (window.AppState && window.AppState.businesses) || [],
        bizMappingRules: (window.AppState && window.AppState.bizMappingRules) || [],
        ordersPageSize: (window.AppState && window.AppState.ordersPageSize) || 10,
        radarCustom: readLocalRadarCustom()
      });
      metaPayload.updatedAt = firebase.firestore.FieldValue.serverTimestamp();

      batch.set(db.collection('ledger_meta').doc('main'), metaPayload);
      opCount++;
      await commitIfNeeded(true);

      lastAppliedRevision = revision;
      lastKnownChunkCount = totalChunks;
      setSyncStatus('synced', `☁️ 동기화됨 (${formatNowTime()})`);
      if (options.manual) {
        showCloudToast(`☁️ 장부 전체(주문 ${orders.length.toLocaleString()}건)가 클라우드에 저장되었어요!`, 'success');
      }
      return true;
    } catch (err) {
      console.error('클라우드 저장 실패:', err);
      setSyncStatus('error', '⚠️ 동기화 실패');
      showCloudToast('⚠️ 클라우드 저장 중 오류가 발생했어요: ' + (err.message || err.code), 'error');
      return false;
    } finally {
      isPushingCloud = false;
      if (pendingPushAfterCurrent) {
        pendingPushAfterCurrent = false;
        scheduleCloudSync();
      }
    }
  }

  function scheduleCloudSync() {
    if (!isCloudInitialized || isApplyingRemoteSnapshot || !currentUserRecord) return;
    if (isReadOnlyViewer()) {
      showCloudToast('👀 조회 전용 계정은 변경 내용이 클라우드에 저장되지 않아요.', 'warning');
      return;
    }
    setSyncStatus('syncing', '⏳ 저장 예약됨...');
    if (syncDebounceTimer) clearTimeout(syncDebounceTimer);
    syncDebounceTimer = setTimeout(() => {
      pushStateToCloud();
    }, 800);
  }

  // ---------------------------------------------------------
  // 클라우드 초기 연결 & 실시간 리스너 시작
  // ---------------------------------------------------------
  async function startCloudSync() {
    stopCloudSync();
    setSyncStatus('syncing', '☁️ 클라우드 연결 중...');

    const metaRef = db.collection('ledger_meta').doc('main');
    const metaSnap = await metaRef.get();

    if (metaSnap.exists && metaSnap.data() && metaSnap.data().initialized) {
      const meta = metaSnap.data();
      const cloudOrderCount = meta.orderCount || 0;
      const localOrderCount = (window.AppState && Array.isArray(window.AppState.rawOrders)) ? window.AppState.rawOrders.length : 0;

      // 안전장치: 클라우드는 아직 0건인데 현재 PC에 기존 데이터가 있으면 먼저 클라우드로 올려서 보호
      if (cloudOrderCount === 0 && localOrderCount > 0 && !isReadOnlyViewer()) {
        isCloudInitialized = true;
        await pushStateToCloud({ manual: false });
        showCloudToast(`☁️ 이 PC의 기존 장부(주문 ${localOrderCount.toLocaleString()}건)를 클라우드에 자동 백업했어요!`, 'success');
      } else {
        const orders = await fetchAllOrderChunks(meta.orderChunkCount || 0);
        lastAppliedRevision = meta.revision || 0;
        applyCloudStateToApp(meta, orders);
        isCloudInitialized = true;
        setSyncStatus('synced', `☁️ 실시간 동기화됨 (${formatNowTime()})`);
        showCloudToast(`☁️ 클라우드 장부 연결 완료! (주문 ${orders.length.toLocaleString()}건)`, 'success');
      }
    } else {
      // 클라우드가 완전히 비어 있는 최초 실행
      isCloudInitialized = true;
      if (hasMeaningfulLocalData() && !isReadOnlyViewer()) {
        const localCount = (window.AppState && window.AppState.rawOrders) ? window.AppState.rawOrders.length : 0;
        await pushStateToCloud({ manual: false });
        showCloudToast(`🎉 이 PC의 장부(주문 ${localCount.toLocaleString()}건)가 클라우드에 처음 등록되었어요! 이제 다른 PC에서도 바로 보입니다.`, 'success');
      } else {
        setSyncStatus('synced', '☁️ 실시간 연결됨 (대기)');
      }
    }

    // 실시간 변경 감지 구독 (다른 PC/모바일에서 저장되면 자동 반영)
    metaUnsubscribe = metaRef.onSnapshot(async (snap) => {
      if (!snap.exists) return;
      const meta = snap.data();
      if (!meta || !meta.initialized) return;
      if (meta.clientSessionId === MY_SESSION_ID) return;
      if (meta.revision && meta.revision === lastAppliedRevision) return;

      try {
        setSyncStatus('syncing', '🔄 다른 기기 변경사항 받는 중...');
        const orders = await fetchAllOrderChunks(meta.orderChunkCount || 0);
        lastAppliedRevision = meta.revision || Date.now();
        applyCloudStateToApp(meta, orders);
        setSyncStatus('synced', `☁️ 실시간 동기화됨 (${formatNowTime()})`);
        showCloudToast(`🔄 ${meta.updatedByName || meta.updatedBy || '다른 기기'}의 변경사항이 자동 반영되었어요!`, 'info');
      } catch (err) {
        console.error('실시간 수신 오류:', err);
        setSyncStatus('error', '⚠️ 수신 오류');
      }
    }, (err) => {
      console.error('Firestore 구독 오류:', err);
      setSyncStatus('error', '⚠️ 연결 끊김');
    });
  }

  function stopCloudSync() {
    if (metaUnsubscribe) {
      metaUnsubscribe();
      metaUnsubscribe = null;
    }
    if (syncDebounceTimer) {
      clearTimeout(syncDebounceTimer);
      syncDebounceTimer = null;
    }
    isCloudInitialized = false;
  }

  // ---------------------------------------------------------
  // 로그인 & 권한 검증 흐름
  // ---------------------------------------------------------
  async function verifyAndEnterApp(user) {
    currentFirebaseUser = user;
    const email = normalizeEmail(user.email);
    showAuthGate('loading', { message: `${email} 권한을 확인하고 있어요...` });

    try {
      const userRef = db.collection('authorized_users').doc(email);
      let snap = await userRef.get();

      if (email === SUPER_ADMIN_EMAIL) {
        // 최고 관리자 자동 등록/보장
        if (!snap.exists || snap.data().role !== 'admin' || snap.data().status !== 'active') {
          const superData = {
            email: SUPER_ADMIN_EMAIL,
            name: (snap.exists && snap.data().name) || user.displayName || '리사 대표 관리자',
            role: 'admin',
            status: 'active',
            isSuperAdmin: true,
            photoURL: user.photoURL || '',
            addedBy: 'system',
            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
          };
          await userRef.set(superData, { merge: true });
          currentUserRecord = superData;
        } else {
          currentUserRecord = snap.data();
          if (user.photoURL && currentUserRecord.photoURL !== user.photoURL) {
            userRef.set({ photoURL: user.photoURL }, { merge: true }).catch(() => {});
          }
        }
      } else {
        if (!snap.exists) {
          // 미등록 사용자 -> 승인 요청함에 자동 기록
          try {
            await db.collection('access_requests').doc(email).set({
              email: email,
              name: user.displayName || email.split('@')[0],
              photoURL: user.photoURL || '',
              status: 'pending',
              requestedAt: firebase.firestore.FieldValue.serverTimestamp()
            }, { merge: true });
          } catch (reqErr) {
            console.warn('승인 요청 기록 실패:', reqErr);
          }
          currentUserRecord = null;
          stopCloudSync();
          showAuthGate('pending', { email: email, blocked: false });
          return;
        }

        const data = snap.data();
        if (data.status !== 'active') {
          currentUserRecord = null;
          stopCloudSync();
          showAuthGate('pending', { email: email, blocked: true });
          return;
        }

        currentUserRecord = data;
        // 로그인 시각/프로필 사진 업데이트 (편집자/조회전용은 authorized_users 쓰기 불가이므로 에러 무시)
        if (data.role === 'admin') {
          userRef.set({
            photoURL: user.photoURL || '',
            lastLoginAt: firebase.firestore.FieldValue.serverTimestamp()
          }, { merge: true }).catch(() => {});
        }
      }

      // 승인 완료 -> 앱 입장 & 클라우드 동기화 시작!
      updateSidebarUserUI(user, currentUserRecord);
      hideAuthGate();
      await startCloudSync();
    } catch (err) {
      console.error('권한 확인 중 오류:', err);
      const code = err && err.code ? String(err.code) : '';
      if (code === 'permission-denied') {
        if (email === SUPER_ADMIN_EMAIL) {
          // Firestore Rules가 아직 기본(차단) 상태일 때 리사님께 친절 안내
          showAuthGate('rules', { email: email });
        } else {
          showAuthGate('pending', { email: email, blocked: false });
        }
      } else {
        showAuthGate('login', {
          error: '서버 연결 중 문제가 생겼어요: ' + (err.message || code)
        });
      }
    }
  }

  async function signInWithGoogle() {
    if (!auth) {
      showAuthGate('login', { error: 'Firebase가 아직 로드되지 않았어요. 잠시 후 다시 눌러주세요.' });
      return;
    }
    const provider = new firebase.auth.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    showAuthGate('loading', { message: '구글 로그인 창을 열고 있어요...' });

    try {
      await auth.signInWithPopup(provider);
      // onAuthStateChanged가 이어서 verifyAndEnterApp 실행
    } catch (err) {
      console.warn('구글 팝업 로그인 실패:', err);
      const code = err && err.code ? String(err.code) : '';
      if (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment') {
        try {
          await auth.signInWithRedirect(provider);
          return;
        } catch (redErr) {
          showAuthGate('login', { error: '구글 로그인 오류: ' + (redErr.message || redErr.code) });
          return;
        }
      }
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        showAuthGate('login', { error: '' });
        return;
      }
      if (code === 'auth/unauthorized-domain') {
        showAuthGate('login', {
          error: '현재 접속 주소가 Firebase 승인 도메인에 등록되어 있지 않아요. Firebase Console > Authentication > Settings > 승인된 도메인에 현재 주소를 추가해 주세요.'
        });
        return;
      }
      showAuthGate('login', { error: '구글 로그인에 실패했어요: ' + (err.message || code) });
    }
  }

  async function signOutGoogle() {
    if (!auth) return;
    stopCloudSync();
    currentFirebaseUser = null;
    currentUserRecord = null;
    try {
      await auth.signOut();
    } catch (e) {
      console.warn('로그아웃 오류:', e);
    }
    showAuthGate('login');
  }

  async function retryAuthCheck() {
    if (auth && auth.currentUser) {
      await verifyAndEnterApp(auth.currentUser);
    } else {
      showAuthGate('login');
    }
  }

  // ---------------------------------------------------------
  // 👑 관리자 전용: 권한 관리 모달
  // ---------------------------------------------------------
  async function openAdminUsersModal() {
    if (!currentUserRecord || currentUserRecord.role !== 'admin') {
      showCloudToast('👑 관리자 계정만 권한을 관리할 수 있어요.', 'warning');
      return;
    }
    const overlay = document.getElementById('adminUsersModalOverlay');
    if (overlay) {
      overlay.classList.add('open');
      overlay.style.display = 'flex';
    }
    await refreshAdminUsersLists();
  }

  function closeAdminUsersModal() {
    const overlay = document.getElementById('adminUsersModalOverlay');
    if (overlay) {
      overlay.classList.remove('open');
      overlay.style.display = 'none';
    }
  }

  async function refreshAdminUsersLists() {
    const usersBody = document.getElementById('adminUsersTableBody');
    const reqContainer = document.getElementById('adminAccessRequestsSection');
    const reqBody = document.getElementById('adminAccessRequestsBody');
    if (!usersBody || !db) return;

    usersBody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:18px;color:#64748b;">목록을 불러오는 중...</td></tr>';

    try {
      const [usersSnap, reqSnap] = await Promise.all([
        db.collection('authorized_users').get(),
        db.collection('access_requests').get()
      ]);

      const users = [];
      usersSnap.forEach((doc) => {
        users.push({ id: doc.id, ...doc.data() });
      });
      users.sort((a, b) => {
        if (normalizeEmail(a.email) === SUPER_ADMIN_EMAIL) return -1;
        if (normalizeEmail(b.email) === SUPER_ADMIN_EMAIL) return 1;
        const roleOrder = { admin: 0, editor: 1, viewer: 2 };
        return (roleOrder[a.role] ?? 9) - (roleOrder[b.role] ?? 9);
      });

      if (users.length === 0) {
        usersBody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:18px;color:#94a3b8;">등록된 사용자가 없습니다.</td></tr>';
      } else {
        usersBody.innerHTML = users.map((u) => {
          const email = normalizeEmail(u.email || u.id);
          const isSuper = email === SUPER_ADMIN_EMAIL;
          const isActive = u.status === 'active';
          const safeEmailAttr = escapeHtmlSafe(email);
          return `
            <tr>
              <td>
                <div style="font-weight:700;color:#0f172a;">${escapeHtmlSafe(u.name || '-')}</div>
                <div style="font-size:12px;color:#64748b;">${safeEmailAttr}</div>
              </td>
              <td>
                ${isSuper
                  ? '<span class="badge admin-badge">👑 최고 관리자</span>'
                  : `<select class="form-control" style="padding:4px 8px;font-size:12px;height:30px;min-width:105px;" onchange="window.AdminAuth.updateUserRole('${safeEmailAttr}', this.value)">
                      <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>관리자 (전체+권한)</option>
                      <option value="editor" ${u.role === 'editor' ? 'selected' : ''}>편집자 (입력·수정)</option>
                      <option value="viewer" ${u.role === 'viewer' ? 'selected' : ''}>조회 전용 (보기만)</option>
                    </select>`
                }
              </td>
              <td style="text-align:center;">
                <span class="badge" style="background:${isActive ? '#dcfce7' : '#fee2e2'};color:${isActive ? '#166534' : '#991b1b'};">
                  ${isActive ? '사용 중' : '차단됨'}
                </span>
              </td>
              <td style="font-size:12px;color:#64748b;">${escapeHtmlSafe(u.addedBy || '-')}</td>
              <td style="text-align:center;white-space:nowrap;">
                ${isSuper
                  ? '<span style="font-size:11px;color:#94a3b8;">보호됨</span>'
                  : `<button type="button" class="btn btn-secondary btn-sm" style="padding:4px 8px;font-size:11px;margin-right:4px;" onclick="window.AdminAuth.toggleUserStatus('${safeEmailAttr}', '${isActive ? 'blocked' : 'active'}')">${isActive ? '차단' : '해제'}</button>
                     <button type="button" class="btn btn-danger btn-sm" style="padding:4px 8px;font-size:11px;background:#fee2e2;color:#b91c1c;border:1px solid #fecaca;" onclick="window.AdminAuth.deleteUser('${safeEmailAttr}')">삭제</button>`
                }
              </td>
            </tr>
          `;
        }).join('');
      }

      // 승인 대기 요청 렌더링
      const existingEmails = new Set(users.map((u) => normalizeEmail(u.email || u.id)));
      const pendingReqs = [];
      reqSnap.forEach((doc) => {
        const d = doc.data() || {};
        const em = normalizeEmail(d.email || doc.id);
        if (!existingEmails.has(em)) {
          pendingReqs.push({ email: em, name: d.name || em.split('@')[0] });
        }
      });

      if (reqContainer && reqBody) {
        if (pendingReqs.length === 0) {
          reqContainer.style.display = 'none';
        } else {
          reqContainer.style.display = 'block';
          reqBody.innerHTML = pendingReqs.map((r) => {
            const em = escapeHtmlSafe(r.email);
            const nm = escapeHtmlSafe(r.name);
            return `
              <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;background:#fffbeb;border:1px solid #fde68a;border-radius:10px;margin-bottom:8px;flex-wrap:wrap;">
                <div>
                  <div style="font-weight:700;font-size:13px;color:#92400e;">${nm}</div>
                  <div style="font-size:12px;color:#b45309;">${em}</div>
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                  <button type="button" class="btn btn-primary btn-sm" style="padding:4px 9px;font-size:11.5px;background:#059669;" onclick="window.AdminAuth.approveRequest('${em}', '${nm}', 'editor')">편집자 승인</button>
                  <button type="button" class="btn btn-secondary btn-sm" style="padding:4px 9px;font-size:11.5px;" onclick="window.AdminAuth.approveRequest('${em}', '${nm}', 'viewer')">조회전용 승인</button>
                  <button type="button" class="btn btn-secondary btn-sm" style="padding:4px 9px;font-size:11.5px;color:#b91c1c;" onclick="window.AdminAuth.rejectRequest('${em}')">거절</button>
                </div>
              </div>
            `;
          }).join('');
        }
      }
    } catch (err) {
      console.error('사용자 목록 조회 실패:', err);
      usersBody.innerHTML = `<tr><td colspan="5" style="text-align:center;padding:18px;color:#dc2626;">불러오기 실패: ${escapeHtmlSafe(err.message || err.code)}</td></tr>`;
    }
  }

  async function addAuthorizedUserFromForm() {
    const emailInput = document.getElementById('newAuthUserEmail');
    const nameInput = document.getElementById('newAuthUserName');
    const roleSelect = document.getElementById('newAuthUserRole');
    if (!emailInput || !roleSelect) return;

    const email = normalizeEmail(emailInput.value);
    const name = (nameInput ? nameInput.value.trim() : '') || email.split('@')[0];
    const role = roleSelect.value || 'editor';

    if (!email || !email.includes('@')) {
      showCloudToast('올바른 구글 이메일 주소를 입력해 주세요! (예: example@gmail.com)', 'warning');
      return;
    }

    try {
      await db.collection('authorized_users').doc(email).set({
        email: email,
        name: name,
        role: email === SUPER_ADMIN_EMAIL ? 'admin' : role,
        status: 'active',
        addedBy: normalizeEmail(currentFirebaseUser.email),
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
      }, { merge: true });

      // 혹시 대기 요청함에 있었다면 정리
      db.collection('access_requests').doc(email).delete().catch(() => {});

      emailInput.value = '';
      if (nameInput) nameInput.value = '';
      showCloudToast(`✅ ${email} (${roleLabel(role)}) 권한을 등록했어요!`, 'success');
      await refreshAdminUsersLists();
    } catch (err) {
      showCloudToast('권한 등록 실패: ' + (err.message || err.code), 'error');
    }
  }

  async function updateUserRole(email, newRole) {
    const target = normalizeEmail(email);
    if (target === SUPER_ADMIN_EMAIL) return;
    try {
      await db.collection('authorized_users').doc(target).set({
        role: newRole,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      showCloudToast(`✅ ${target} 권한을 [${roleLabel(newRole)}]로 변경했어요.`, 'success');
    } catch (err) {
      showCloudToast('권한 변경 실패: ' + (err.message || err.code), 'error');
      await refreshAdminUsersLists();
    }
  }

  async function toggleUserStatus(email, nextStatus) {
    const target = normalizeEmail(email);
    if (target === SUPER_ADMIN_EMAIL) return;
    try {
      await db.collection('authorized_users').doc(target).set({
        status: nextStatus,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      showCloudToast(nextStatus === 'active' ? `✅ ${target} 차단을 해제했어요.` : `⛔ ${target} 접근을 차단했어요.`, 'info');
      await refreshAdminUsersLists();
    } catch (err) {
      showCloudToast('상태 변경 실패: ' + (err.message || err.code), 'error');
    }
  }

  async function deleteUser(email) {
    const target = normalizeEmail(email);
    if (target === SUPER_ADMIN_EMAIL) return;
    if (!confirm(`${target} 사용자의 접근 권한을 삭제할까요?`)) return;
    try {
      await db.collection('authorized_users').doc(target).delete();
      showCloudToast(`🗑️ ${target} 권한을 삭제했어요.`, 'info');
      await refreshAdminUsersLists();
    } catch (err) {
      showCloudToast('삭제 실패: ' + (err.message || err.code), 'error');
    }
  }

  async function approveRequest(email, name, role) {
    const target = normalizeEmail(email);
    try {
      await db.collection('authorized_users').doc(target).set({
        email: target,
        name: name || target.split('@')[0],
        role: role,
        status: 'active',
        addedBy: normalizeEmail(currentFirebaseUser.email),
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      await db.collection('access_requests').doc(target).delete().catch(() => {});
      showCloudToast(`✅ ${target}님을 [${roleLabel(role)}]로 승인했어요!`, 'success');
      await refreshAdminUsersLists();
    } catch (err) {
      showCloudToast('승인 실패: ' + (err.message || err.code), 'error');
    }
  }

  async function rejectRequest(email) {
    const target = normalizeEmail(email);
    try {
      await db.collection('access_requests').doc(target).delete();
      showCloudToast(`요청(${target})을 삭제했어요.`, 'info');
      await refreshAdminUsersLists();
    } catch (err) {
      showCloudToast('요청 삭제 실패: ' + (err.message || err.code), 'error');
    }
  }

  // ---------------------------------------------------------
  // JSON 전체 백업 / 복원 (안전망)
  // ---------------------------------------------------------
  function exportFullBackupJson() {
    if (!window.AppState) return;
    const payload = {
      exportedAt: new Date().toISOString(),
      rawOrders: window.AppState.rawOrders || [],
      bankAccounts: window.AppState.bankAccounts || [],
      marketSettlements: window.AppState.marketSettlements || [],
      cardSettings: window.AppState.cardSettings || [],
      bankTransactions: window.AppState.bankTransactions || [],
      customExpenses: window.AppState.customExpenses || [],
      customAssets: window.AppState.customAssets || [],
      inventoryUnitCosts: window.AppState.inventoryUnitCosts || {},
      businesses: window.AppState.businesses || [],
      bizMappingRules: window.AppState.bizMappingRules || [],
      ordersPageSize: window.AppState.ordersPageSize || 10,
      radarCustom: readLocalRadarCustom()
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `매출장부_전체백업_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showCloudToast('📥 장부 전체 백업 파일(JSON)을 내려받았어요!', 'success');
  }

  function importFullBackupJson(file) {
    if (!file) return;
    if (isReadOnlyViewer()) {
      showCloudToast('👀 조회 전용 계정은 백업을 복원할 수 없어요.', 'warning');
      return;
    }
    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const parsed = JSON.parse(e.target.result);
        if (!confirm(`백업 파일(주문 ${(parsed.rawOrders || []).length.toLocaleString()}건)로 현재 장부를 복원하고 클라우드에도 저장할까요?`)) {
          return;
        }
        applyCloudStateToApp(parsed, parsed.rawOrders || []);
        await pushStateToCloud({ manual: true });
      } catch (err) {
        showCloudToast('백업 파일 형식이 올바르지 않아요: ' + err.message, 'error');
      }
    };
    reader.readAsText(file);
  }

  // ---------------------------------------------------------
  // 초기화
  // ---------------------------------------------------------
  function initFirebaseSync() {
    if (typeof window.firebase === 'undefined') {
      console.error('Firebase SDK가 로드되지 않았습니다.');
      showAuthGate('login', { error: 'Firebase 라이브러리 로드에 실패했어요. 인터넷 연결을 확인한 뒤 새로고침해 주세요.' });
      return;
    }

    if (!firebase.apps.length) {
      firebase.initializeApp(firebaseConfig);
    }
    auth = firebase.auth();
    db = firebase.firestore();

    // 구글 로그인 버튼 / 로그아웃 버튼 이벤트 연결
    const btnGoogleLogin = document.getElementById('btnGoogleLoginGate');
    if (btnGoogleLogin) btnGoogleLogin.addEventListener('click', signInWithGoogle);

    const btnLogoutSidebar = document.getElementById('googleAuthBtn');
    if (btnLogoutSidebar) {
      btnLogoutSidebar.addEventListener('click', () => {
        if (confirm('로그아웃하고 구글 계정 선택 화면으로 이동할까요?')) {
          signOutGoogle();
        }
      });
    }

    const btnSyncNow = document.getElementById('btnCloudSyncNow');
    if (btnSyncNow) {
      btnSyncNow.addEventListener('click', () => pushStateToCloud({ manual: true }));
    }

    const btnOpenAdmin = document.getElementById('btnOpenAdminUsers');
    if (btnOpenAdmin) {
      btnOpenAdmin.addEventListener('click', openAdminUsersModal);
    }

    showAuthGate('loading', { message: '구글 로그인 상태를 확인하고 있어요...' });

    auth.onAuthStateChanged((user) => {
      if (!user) {
        stopCloudSync();
        currentFirebaseUser = null;
        currentUserRecord = null;
        showAuthGate('login');
      } else {
        verifyAndEnterApp(user);
      }
    });
  }

  // 전역 공개 API
  window.scheduleCloudSync = scheduleCloudSync;
  window.pushStateToCloud = pushStateToCloud;
  window.isReadOnlyViewer = isReadOnlyViewer;
  window.getCurrentUserRole = getCurrentUserRole;
  window.AdminAuth = {
    signInWithGoogle,
    signOutGoogle,
    retryAuthCheck,
    openAdminUsersModal,
    closeAdminUsersModal,
    refreshAdminUsersLists,
    addAuthorizedUserFromForm,
    updateUserRole,
    toggleUserStatus,
    deleteUser,
    approveRequest,
    rejectRequest,
    exportFullBackupJson,
    importFullBackupJson
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initFirebaseSync);
  } else {
    initFirebaseSync();
  }
})();
