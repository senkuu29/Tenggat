/**
 * ============================================================================
 * TENGGAT — Aplikasi Manajemen Tugas Kuliah Bergaya Notion
 * ============================================================================
 * Arsitektur Data : User -> Semesters -> Courses (Mata Kuliah) -> Tasks (Tugas)
 * Penyimpanan     : Hibrida (Seed awal dari academic-data.json + Real-time LocalStorage)
 * Integrasi Auth  : Terhubung dengan sesi `userLogin` dari mekanisme login JSON
 * ============================================================================
 */

'use strict';

// Konstanta kunci LocalStorage dan batas ukuran file Base64 (500 KB)
const STORAGE_KEY_DB = 'tenggat_academic_db';
const INITIAL_DATA_URL = 'assets/js/academic-data.json';
const MAX_BASE64_FILE_BYTES = 500 * 1024; // 500 KB
const STATUS_LIST = ['Belum Mulai', 'Proses', 'Selesai'];
const PRIORITY_LIST = ['Rendah', 'Sedang', 'Tinggi'];
const COURSE_COLORS = ['pink', 'peach', 'lavender', 'mint'];

/**
 * Data cadangan minimal jika fetch() diblokir saat file dibuka langsung lewat file://
 */
const FALLBACK_SEED_DB = {
  users: [
    {
      id: 'deden',
      username: 'deden',
      displayName: 'Deden',
      avatar: './assets/images/myFoto.png',
      semesters: [
        {
          id: 'sem-3',
          name: 'Semester 3',
          courses: [
            {
              id: 'crs-pi',
              name: 'Pemrograman Internet',
              room: 'Lab Web 01',
              sks: 3,
              lecturer: 'Dr. Ahmad Fauzi, M.Kom.',
              color: 'pink',
              notes: 'Fokus HTML5, Tailwind CSS, JavaScript ES6+, dan LocalStorage.',
              tasks: [
                {
                  id: 'tsk-uas-pi',
                  title: 'Project UAS: Web Manajemen Tugas Ala Notion',
                  status: 'Proses',
                  deadline: '2026-12-06T23:59',
                  priority: 'Tinggi',
                  notes: 'Lengkapi fitur Export/Import JSON dan Side-Peek Drawer.',
                  links: [],
                  files: []
                }
              ]
            }
          ]
        }
      ]
    }
  ]
};

/**
 * State Global Aplikasi
 */
const state = {
  authUser: null,                 // Objek user dari localStorage ('userLogin')
  db: { users: [] },              // Seluruh database akademik di localStorage
  activeView: 'overview',         // 'overview' | 'course'
  selectedSemesterId: null,       // ID semester untuk matkul aktif
  selectedCourseId: null,         // ID matkul aktif saat berada di detail view
  overviewSemesterFilter: 'all',  // Filter pill semester di Dashboard Overview
  showCompletedInOverview: false, // Toggle tampilkan tugas selesai di Deadline Terdekat
  taskViewMode: 'table',          // 'table' | 'board'
  expandedSemesters: new Set(),   // Daftar semester yang dropdown-nya terbuka di sidebar
  drawerTaskRef: null,            // { semesterId, courseId, taskId } untuk Side-Peek Drawer
  confirmCallback: null,          // Callback aksi konfirmasi hapus
  draggedTaskId: null             // ID tugas yang sedang di-drag pada Board View
};

// ============================================================================
// 1. UTILITAS KEAMANAN, FORMAT TANGGAL & HITUNGAN MUNDUR
// ============================================================================

/**
 * Menghindari injeksi HTML (XSS) saat merender teks input user ke innerHTML
 */
function escapeHTML(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Validasi dan normalisasi URL agar aman diklik (mencegah protokol berbahaya seperti javascript:)
 */
function sanitizeUrl(rawUrl) {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withProtocol);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
    return '';
  } catch {
    return '';
  }
}

/**
 * Membuat ID unik ringkas untuk semester, matkul, tugas, link, atau file
 */
function generateId(prefix = 'id') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * Memformat ukuran file menjadi satuan B / KB / MB
 */
function formatFileSize(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Memformat string datetime-local (YYYY-MM-DDTHH:mm) ke format lokal Indonesia
 */
function formatDeadline(deadlineStr) {
  if (!deadlineStr) return '-';
  const date = new Date(deadlineStr);
  if (Number.isNaN(date.getTime())) return deadlineStr;

  const datePart = date.toLocaleDateString('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric'
  });
  const timePart = date.toLocaleTimeString('id-ID', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  return `${datePart}, ${timePart}`;
}

/**
 * Menghitung selisih hari secara dinamis dari hari ini untuk label Hitungan Mundur
 * Contoh hasil: "H-3", "Hari ini", "Terlambat 2 hari", "Selesai"
 */
function getCountdownInfo(deadlineStr, status) {
  if (status === 'Selesai') {
    return {
      label: 'Selesai',
      className: 'countdown-done',
      diffDays: Infinity
    };
  }

  if (!deadlineStr) {
    return {
      label: 'Tanpa tenggat',
      className: 'countdown-safe',
      diffDays: 9999
    };
  }

  const deadlineDate = new Date(deadlineStr);
  if (Number.isNaN(deadlineDate.getTime())) {
    return { label: '-', className: 'countdown-safe', diffDays: 9999 };
  }

  const now = new Date();
  // Normalisasi ke awal hari (00:00:00) agar selisih hari kalender akurat
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const targetStart = new Date(deadlineDate.getFullYear(), deadlineDate.getMonth(), deadlineDate.getDate());
  const msPerDay = 24 * 60 * 60 * 1000;
  const diffDays = Math.round((targetStart.getTime() - todayStart.getTime()) / msPerDay);

  if (diffDays < 0) {
    return {
      label: `Terlambat ${Math.abs(diffDays)} hari`,
      className: 'countdown-overdue',
      diffDays
    };
  }

  if (diffDays === 0) {
    const isPastHour = deadlineDate.getTime() < now.getTime();
    return {
      label: isPastHour ? 'Hari ini (Lewat)' : 'Hari ini',
      className: isPastHour ? 'countdown-overdue' : 'countdown-today',
      diffDays: 0
    };
  }

  if (diffDays <= 3) {
    return {
      label: `H-${diffDays}`,
      className: 'countdown-soon',
      diffDays
    };
  }

  return {
    label: `H-${diffDays}`,
    className: 'countdown-safe',
    diffDays
  };
}

/**
 * Mengembalikan class CSS badge Status bergaya Notion
 */
function getStatusBadgeClass(status) {
  if (status === 'Proses') return 'status-proses';
  if (status === 'Selesai') return 'status-selesai';
  return 'status-belum';
}

/**
 * Mengembalikan class CSS badge Prioritas
 */
function getPriorityBadgeClass(priority) {
  if (priority === 'Tinggi') return 'priority-tinggi';
  if (priority === 'Rendah') return 'priority-rendah';
  return 'priority-sedang';
}

/**
 * Mengembalikan nama ikon Lucide untuk Status, Prioritas, dan Countdown
 */
function getStatusIcon(status) {
  if (status === 'Proses') return 'clock';
  if (status === 'Selesai') return 'check-circle-2';
  return 'circle-dashed';
}

function getPriorityIcon(priority) {
  if (priority === 'Tinggi') return 'flame';
  if (priority === 'Rendah') return 'arrow-down';
  return 'flag';
}

function getCountdownIcon(countdownClass) {
  if (countdownClass === 'countdown-done') return 'check';
  if (countdownClass === 'countdown-overdue') return 'alert-circle';
  if (countdownClass === 'countdown-today') return 'alarm-clock';
  return 'timer';
}

/**
 * Merender ulang ikon Lucide secara aman setelah pembaruan DOM
 */
function refreshIcons() {
  if (typeof window.lucide !== 'undefined') {
    window.lucide.createIcons();
  }
}

/**
 * Menampilkan notifikasi toast singkat di pojok kanan bawah
 */
function showToast(message, type = 'info') {
  const container = document.getElementById('toastContainer');
  if (!container) return;

  const colors = {
    success: 'bg-[#18181B] text-white border-[#18181B]',
    error: 'bg-rose-600 text-white border-rose-700',
    warning: 'bg-amber-500 text-white border-amber-600',
    info: 'bg-[#18181B] text-white border-[#18181B]'
  };

  const toast = document.createElement('div');
  toast.className = `pointer-events-auto px-4 py-2.5 rounded-2xl text-xs font-semibold shadow-lg border transition-all duration-300 flex items-center gap-2 ${colors[type] || colors.info}`;
  toast.textContent = message;
  container.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(8px)';
    setTimeout(() => toast.remove(), 260);
  }, 3200);
}

// ============================================================================
// 2. INTEGRASI AUTH JSON & PENYIMPANAN HIBRIDA (JSON + LOCALSTORAGE)
// ============================================================================

/**
 * Membaca sesi userLogin dari localStorage yang dibuat oleh pages/login.html
 */
function getLoggedInUser() {
  const raw = localStorage.getItem('userLogin');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const username = (parsed.username || parsed.nama || parsed.id || '').trim();
    if (!username) return null;
    return {
      username,
      displayName: parsed.displayName || parsed.nama || capitalizeFirst(username),
      avatar: parsed.avatar || './assets/images/myFoto.png'
    };
  } catch {
    return null;
  }
}

function capitalizeFirst(str) {
  if (!str) return '';
  return str.charAt(0).toUpperCase() + str.slice(1);
}

/**
 * Fungsi Logout terhubung ke mekanisme userLogin yang sudah ada
 */
function handleLogout() {
  localStorage.removeItem('userLogin');
  window.location.href = 'pages/login.html';
}

/**
 * Memastikan struktur objek user, semester, matkul, dan tugas selalu lengkap
 */
function normalizeUserRecord(userObj, fallbackAuth) {
  const username = (userObj.username || userObj.id || fallbackAuth.username).trim();
  const semesters = Array.isArray(userObj.semesters) ? userObj.semesters : [];

  return {
    id: userObj.id || username,
    username,
    displayName: userObj.displayName || fallbackAuth.displayName || capitalizeFirst(username),
    avatar: userObj.avatar || fallbackAuth.avatar || './assets/images/myFoto.png',
    semesters: semesters.map((sem) => ({
      id: sem.id || generateId('sem'),
      name: sem.name || 'Semester Baru',
      courses: Array.isArray(sem.courses)
        ? sem.courses.map((crs) => ({
            id: crs.id || generateId('crs'),
            name: crs.name || 'Mata Kuliah',
            room: crs.room || crs.code || '-',
            sks: Number(crs.sks) > 0 ? Number(crs.sks) : 3,
            lecturer: crs.lecturer || '-',
            color: COURSE_COLORS.includes(crs.color) ? crs.color : 'pink',
            notes: crs.notes || '',
            tasks: Array.isArray(crs.tasks)
              ? crs.tasks.map((tsk) => ({
                  id: tsk.id || generateId('tsk'),
                  title: tsk.title || 'Tugas Baru',
                  status: STATUS_LIST.includes(tsk.status) ? tsk.status : 'Belum Mulai',
                  deadline: tsk.deadline || '',
                  priority: PRIORITY_LIST.includes(tsk.priority) ? tsk.priority : 'Sedang',
                  notes: tsk.notes || '',
                  links: Array.isArray(tsk.links) ? tsk.links : [],
                  files: Array.isArray(tsk.files) ? tsk.files : []
                }))
              : []
          }))
        : []
    }))
  };
}

/**
 * Inisialisasi database hibrida:
 * 1. Cek localStorage terlebih dahulu.
 * 2. Jika masih kosong, ambil struktur/data awal dari assets/js/academic-data.json.
 * 3. Pastikan user yang sedang login memiliki node datanya di hierarki User -> Semesters -> Courses -> Tasks.
 */
async function initDatabase() {
  const existingRaw = localStorage.getItem(STORAGE_KEY_DB);

  if (existingRaw) {
    try {
      const parsed = JSON.parse(existingRaw);
      if (parsed && Array.isArray(parsed.users)) {
        state.db = parsed;
      }
    } catch (err) {
      console.warn('Data localStorage rusak, memuat ulang dari JSON awal:', err);
    }
  }

  // Jika localStorage masih kosong atau belum valid, fetch dari JSON awal
  if (!state.db || !Array.isArray(state.db.users) || state.db.users.length === 0) {
    try {
      const response = await fetch(INITIAL_DATA_URL);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const jsonData = await response.json();
      state.db = jsonData && Array.isArray(jsonData.users) ? jsonData : structuredClone(FALLBACK_SEED_DB);
    } catch (error) {
      console.warn('Gagal mengambil academic-data.json, memakai data seed cadangan:', error);
      state.db = structuredClone(FALLBACK_SEED_DB);
    }
  }

  // Hubungkan sesi userLogin dengan node data akademik miliknya
  let currentUser = state.db.users.find(
    (u) => u.username?.toLowerCase() === state.authUser.username.toLowerCase()
  );

  if (!currentUser) {
    // Jika user baru (misalnya dari register) belum ada di seed JSON, buatkan workspace awal
    currentUser = normalizeUserRecord(
      {
        id: state.authUser.username,
        username: state.authUser.username,
        displayName: state.authUser.displayName,
        avatar: state.authUser.avatar,
        semesters: [
          {
            id: generateId('sem'),
            name: 'Semester 1',
            courses: []
          }
        ]
      },
      state.authUser
    );
    state.db.users.push(currentUser);
  } else {
    // Normalisasi agar struktur selalu konsisten
    const idx = state.db.users.indexOf(currentUser);
    currentUser = normalizeUserRecord(currentUser, state.authUser);
    state.db.users[idx] = currentUser;
  }

  // Buka dropdown semua semester secara default saat pertama kali dimuat
  currentUser.semesters.forEach((sem) => state.expandedSemesters.add(sem.id));
  saveDatabase();
}

/**
 * Menyimpan seluruh perubahan state.db secara real-time ke localStorage
 */
function saveDatabase() {
  try {
    localStorage.setItem(STORAGE_KEY_DB, JSON.stringify(state.db));
    return true;
  } catch (error) {
    console.error('Gagal menyimpan ke localStorage:', error);
    showToast('Penyimpanan penuh! Hapus beberapa lampiran file besar.', 'error');
    return false;
  }
}

/**
 * Mengambil objek user aktif dari state.db
 */
function getCurrentUserData() {
  return state.db.users.find(
    (u) => u.username?.toLowerCase() === state.authUser.username.toLowerCase()
  );
}

/**
 * Helper pencarian Semester, Mata Kuliah, dan Tugas berdasarkan ID
 */
function findSemester(semesterId) {
  const user = getCurrentUserData();
  return user?.semesters.find((s) => s.id === semesterId) || null;
}

function findCourse(semesterId, courseId) {
  const sem = findSemester(semesterId);
  const course = sem?.courses.find((c) => c.id === courseId) || null;
  return { semester: sem, course };
}

function findTask(semesterId, courseId, taskId) {
  const { semester, course } = findCourse(semesterId, courseId);
  const task = course?.tasks.find((t) => t.id === taskId) || null;
  return { semester, course, task };
}

// ============================================================================
// 3. FITUR EXPORT & IMPORT JSON
// ============================================================================

/**
 * Mengunduh backup data akademik user aktif ke file .json
 */
function exportUserDataJSON() {
  const userData = getCurrentUserData();
  if (!userData) return;

  const payload = {
    exportedAt: new Date().toISOString(),
    app: 'Tenggat Academic Workspace',
    user: userData
  };

  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const dateStamp = new Date().toISOString().slice(0, 10);

  const link = document.createElement('a');
  link.href = url;
  link.download = `tenggat-backup-${userData.username}-${dateStamp}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);

  showToast('Backup JSON berhasil diunduh!', 'success');
}

/**
 * Memulihkan data akademik dari file .json yang diunggah user
 */
function importUserDataJSON(file) {
  if (!file) return;

  const reader = new FileReader();
  reader.onload = (event) => {
    try {
      const parsed = JSON.parse(event.target.result);
      let importedUser = null;

      // Mendukung format export { user: {...} }, format langsung { semesters: [...] }, atau format { users: [...] }
      if (parsed && parsed.user && Array.isArray(parsed.user.semesters)) {
        importedUser = parsed.user;
      } else if (parsed && Array.isArray(parsed.semesters)) {
        importedUser = parsed;
      } else if (parsed && Array.isArray(parsed.users)) {
        importedUser =
          parsed.users.find((u) => u.username?.toLowerCase() === state.authUser.username.toLowerCase()) ||
          parsed.users[0];
      }

      if (!importedUser || !Array.isArray(importedUser.semesters)) {
        showToast('Format file JSON tidak valid untuk Tenggat.', 'error');
        return;
      }

      const currentUser = getCurrentUserData();
      const idx = state.db.users.indexOf(currentUser);
      const normalized = normalizeUserRecord(
        {
          ...importedUser,
          id: currentUser.id,
          username: currentUser.username,
          displayName: importedUser.displayName || currentUser.displayName
        },
        state.authUser
      );

      state.db.users[idx] = normalized;
      state.expandedSemesters.clear();
      normalized.semesters.forEach((s) => state.expandedSemesters.add(s.id));
      state.activeView = 'overview';
      state.selectedSemesterId = null;
      state.selectedCourseId = null;
      closeTaskDrawer();

      if (saveDatabase()) {
        renderAll();
        showToast('Data akademik berhasil dipulihkan dari JSON!', 'success');
      }
    } catch (error) {
      console.error('Import JSON gagal:', error);
      showToast('File JSON gagal dibaca. Pastikan format JSON valid.', 'error');
    }
  };

  reader.readAsText(file);
}

// ============================================================================
// 4. RENDER SIDEBAR (PROFIL, SEMESTER DROPDOWN & MATA KULIAH)
// ============================================================================

function renderSidebar() {
  const userData = getCurrentUserData();
  if (!userData) return;

  // Update Profil User Aktif
  const nameEl = document.getElementById('sidebarUserName');
  const handleEl = document.getElementById('sidebarUserHandle');
  const avatarEl = document.getElementById('sidebarAvatar');
  if (nameEl) nameEl.textContent = userData.displayName || userData.username;
  if (handleEl) handleEl.textContent = `@${userData.username}`;
  if (avatarEl && userData.avatar) avatarEl.src = userData.avatar;

  // Hitung total tugas aktif (belum selesai) untuk badge Overview
  let activeTasksCount = 0;
  userData.semesters.forEach((sem) => {
    sem.courses.forEach((crs) => {
      crs.tasks.forEach((tsk) => {
        if (tsk.status !== 'Selesai') activeTasksCount++;
      });
    });
  });

  const navOverview = document.getElementById('navOverview');
  const countBadge = document.getElementById('overviewTaskCount');
  if (countBadge) countBadge.textContent = activeTasksCount;
  if (navOverview) {
    navOverview.classList.toggle('active', state.activeView === 'overview');
  }

  // Render daftar dropdown Semester & Mata Kuliah
  const container = document.getElementById('sidebarSemesters');
  if (!container) return;

  if (userData.semesters.length === 0) {
    container.innerHTML = `
      <div class="px-3 py-5 text-center rounded-2xl bg-white/60 border border-dashed border-[#D6CCC7]">
        <p class="text-xs text-[#6E6A69] mb-2">Belum ada semester.</p>
        <button type="button" onclick="openSemesterModal()" class="px-3 py-1.5 rounded-xl bg-[#18181B] text-white text-xs font-semibold cursor-pointer">
          + Tambah Semester
        </button>
      </div>
    `;
    refreshIcons();
    return;
  }

  container.innerHTML = userData.semesters
    .map((sem) => {
      const isExpanded = state.expandedSemesters.has(sem.id);
      const coursesHtml =
        sem.courses.length > 0
          ? sem.courses
              .map((crs) => {
                const isCourseActive =
                  state.activeView === 'course' &&
                  state.selectedSemesterId === sem.id &&
                  state.selectedCourseId === crs.id;
                const openTasks = crs.tasks.filter((t) => t.status !== 'Selesai').length;
                return `
                  <div class="sidebar-course-item group-row ${isCourseActive ? 'active' : ''}"
                       onclick="selectCourse('${escapeHTML(sem.id)}', '${escapeHTML(crs.id)}')">
                    <div class="flex items-center gap-2 min-w-0 flex-1">
                      <span class="w-2.5 h-2.5 rounded-full shrink-0 dot-${escapeHTML(crs.color)}"></span>
                      <i data-lucide="book-open" class="w-3.5 h-3.5 shrink-0 text-[#6E6A69]"></i>
                      <span class="truncate" title="${escapeHTML(crs.name)}">${escapeHTML(crs.name)}</span>
                    </div>
                    <div class="flex items-center gap-1 shrink-0">
                      <div class="hover-actions flex items-center gap-0.5">
                        <button type="button"
                                onclick="event.stopPropagation(); openCourseModal('${escapeHTML(sem.id)}', '${escapeHTML(crs.id)}')"
                                class="p-1 rounded hover:bg-[#EFE7E3] text-[#6E6A69] hover:text-[#18181B] cursor-pointer"
                                title="Edit Matkul">
                          <i data-lucide="pencil" class="w-3 h-3"></i>
                        </button>
                        <button type="button"
                                onclick="event.stopPropagation(); confirmDeleteCourse('${escapeHTML(sem.id)}', '${escapeHTML(crs.id)}')"
                                class="p-1 rounded hover:bg-rose-100 text-[#6E6A69] hover:text-rose-600 cursor-pointer"
                                title="Hapus Matkul">
                          <i data-lucide="trash-2" class="w-3 h-3"></i>
                        </button>
                      </div>
                      ${
                        openTasks > 0
                          ? `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-[#EFE7E3] text-[#18181B]">${openTasks}</span>`
                          : ''
                      }
                    </div>
                  </div>
                `;
              })
              .join('')
          : `<div class="px-3 py-1.5 text-[11px] text-[#6E6A69] italic">Belum ada mata kuliah</div>`;

      return `
        <div class="rounded-2xl bg-white/40 p-1.5">
          <div class="group-row flex items-center justify-between gap-1 px-1.5 py-1 rounded-xl hover:bg-white/70 transition-colors">
            <button type="button"
                    onclick="toggleSemesterDropdown('${escapeHTML(sem.id)}')"
                    class="flex items-center gap-1.5 flex-1 min-w-0 text-left text-xs font-bold text-[#18181B] cursor-pointer py-0.5">
              <i data-lucide="${isExpanded ? 'chevron-down' : 'chevron-right'}" class="w-3.5 h-3.5 shrink-0 text-[#6E6A69]"></i>
              <i data-lucide="${isExpanded ? 'folder-open' : 'folder'}" class="w-3.5 h-3.5 shrink-0 text-[#18181B]"></i>
              <span class="truncate">${escapeHTML(sem.name)}</span>
            </button>
            <div class="hover-actions flex items-center gap-0.5 shrink-0">
              <button type="button"
                      onclick="openCourseModal('${escapeHTML(sem.id)}')"
                      class="p-1 rounded hover:bg-[#EFE7E3] text-[#18181B] cursor-pointer"
                      title="Tambah Mata Kuliah">
                <i data-lucide="plus" class="w-3.5 h-3.5"></i>
              </button>
              <button type="button"
                      onclick="openSemesterModal('${escapeHTML(sem.id)}')"
                      class="p-1 rounded hover:bg-[#EFE7E3] text-[#6E6A69] hover:text-[#18181B] cursor-pointer"
                      title="Edit Nama Semester">
                <i data-lucide="pencil" class="w-3 h-3"></i>
              </button>
              <button type="button"
                      onclick="confirmDeleteSemester('${escapeHTML(sem.id)}')"
                      class="p-1 rounded hover:bg-rose-100 text-[#6E6A69] hover:text-rose-600 cursor-pointer"
                      title="Hapus Semester">
                <i data-lucide="trash-2" class="w-3 h-3"></i>
              </button>
            </div>
          </div>
          ${isExpanded ? `<div class="mt-1 pl-2 space-y-0.5">${coursesHtml}</div>` : ''}
        </div>
      `;
    })
    .join('');

  refreshIcons();
}

// ============================================================================
// 5. RENDER AREA UTAMA (DASHBOARD OVERVIEW & DETAIL MATA KULIAH)
// ============================================================================

function renderMainContent() {
  if (state.activeView === 'course' && state.selectedSemesterId && state.selectedCourseId) {
    const { semester, course } = findCourse(state.selectedSemesterId, state.selectedCourseId);
    if (semester && course) {
      renderCourseDetail(semester, course);
      return;
    }
    // Fallback ke overview jika matkul tidak ditemukan (misal baru dihapus)
    state.activeView = 'overview';
    state.selectedSemesterId = null;
    state.selectedCourseId = null;
  }

  renderDashboardOverview();
}

/**
 * Tampilan Default: Dashboard Overview
 * Menampilkan Statistik Tugas, Ringkasan "Deadline Terdekat" terurut otomatis,
 * serta grid kartu mata kuliah pastel sesuai template awal.
 */
function renderDashboardOverview() {
  const mainEl = document.getElementById('mainContent');
  const userData = getCurrentUserData();
  if (!mainEl || !userData) return;

  // Kumpulkan seluruh tugas dan seluruh mata kuliah dari semua semester
  const allTasks = [];
  const allCourses = [];

  userData.semesters.forEach((sem) => {
    sem.courses.forEach((crs) => {
      allCourses.push({ semester: sem, course: crs });
      crs.tasks.forEach((tsk) => {
        allTasks.push({
          semesterId: sem.id,
          semesterName: sem.name,
          courseId: crs.id,
          courseName: crs.name,
          courseRoom: crs.room || crs.code || '-',
          courseColor: crs.color,
          task: tsk
        });
      });
    });
  });

  // Statistik singkat jumlah tugas
  const totalTasks = allTasks.length;
  const countBelum = allTasks.filter((item) => item.task.status === 'Belum Mulai').length;
  const countProses = allTasks.filter((item) => item.task.status === 'Proses').length;
  const countSelesai = allTasks.filter((item) => item.task.status === 'Selesai').length;
  const completionPct = totalTasks > 0 ? Math.round((countSelesai / totalTasks) * 100) : 0;

  // Urutkan "Deadline Terdekat" berdasarkan sisa waktu paling mepet
  const upcomingTasks = allTasks
    .filter((item) => (state.showCompletedInOverview ? true : item.task.status !== 'Selesai'))
    .sort((a, b) => {
      // Jika menampilkan selesai, taruh tugas belum selesai di atas
      if (a.task.status === 'Selesai' && b.task.status !== 'Selesai') return 1;
      if (a.task.status !== 'Selesai' && b.task.status === 'Selesai') return -1;
      const timeA = a.task.deadline ? new Date(a.task.deadline).getTime() : Number.MAX_SAFE_INTEGER;
      const timeB = b.task.deadline ? new Date(b.task.deadline).getTime() : Number.MAX_SAFE_INTEGER;
      return timeA - timeB;
    });

  // Filter daftar matkul berdasarkan pill semester
  const filteredCourses =
    state.overviewSemesterFilter === 'all'
      ? allCourses
      : allCourses.filter((c) => c.semester.id === state.overviewSemesterFilter);

  const deadlineRowsHtml =
    upcomingTasks.length > 0
      ? upcomingTasks
          .map((item) => {
            const countdown = getCountdownInfo(item.task.deadline, item.task.status);
            return `
              <div onclick="openTaskDrawer('${escapeHTML(item.semesterId)}', '${escapeHTML(item.courseId)}', '${escapeHTML(item.task.id)}')"
                   class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-2xl bg-[#FAF6F5] hover:bg-[#EFE7E3]/75 transition-colors cursor-pointer border border-[#E5DCD7]/70">
                <div class="flex items-start gap-3 min-w-0">
                  <span class="w-3 h-3 rounded-full mt-1.5 shrink-0 dot-${escapeHTML(item.courseColor)}"></span>
                  <div class="min-w-0">
                    <div class="text-sm font-bold text-[#18181B] truncate">${escapeHTML(item.task.title)}</div>
                    <div class="flex flex-wrap items-center gap-2 mt-1 text-xs text-[#6E6A69]">
                      <button type="button"
                              onclick="event.stopPropagation(); selectCourse('${escapeHTML(item.semesterId)}', '${escapeHTML(item.courseId)}')"
                              class="font-semibold text-[#18181B] hover:underline cursor-pointer">
                        ${escapeHTML(item.courseName)}
                      </button>
                      <span>•</span>
                      <span>${escapeHTML(item.semesterName)}</span>
                      <span>•</span>
                      <span class="inline-flex items-center gap-1">
                        <i data-lucide="calendar-clock" class="w-3.5 h-3.5"></i>
                        ${escapeHTML(formatDeadline(item.task.deadline))}
                      </span>
                    </div>
                  </div>
                </div>
                <div class="flex flex-wrap items-center gap-2 shrink-0">
                  <span class="countdown-badge ${countdown.className}">
                    <i data-lucide="${getCountdownIcon(countdown.className)}" class="w-3 h-3"></i>
                    ${escapeHTML(countdown.label)}
                  </span>
                  <span class="priority-badge ${getPriorityBadgeClass(item.task.priority)}">
                    <i data-lucide="${getPriorityIcon(item.task.priority)}" class="w-3 h-3"></i>
                    ${escapeHTML(item.task.priority)}
                  </span>
                  <span class="status-badge ${getStatusBadgeClass(item.task.status)}">
                    <i data-lucide="${getStatusIcon(item.task.status)}" class="w-3 h-3"></i>
                    ${escapeHTML(item.task.status)}
                  </span>
                </div>
              </div>
            `;
          })
          .join('')
      : `
        <div class="text-center py-8 px-4 rounded-2xl bg-[#FAF6F5] border border-dashed border-[#D6CCC7]">
          <p class="text-sm font-semibold text-[#18181B]">Semua tugas sudah beres!</p>
          <p class="text-xs text-[#6E6A69] mt-1">Pilih mata kuliah di sidebar untuk menambahkan tugas baru.</p>
        </div>
      `;

  const semesterPillsHtml = `
    <button type="button"
            onclick="setOverviewSemesterFilter('all')"
            class="cat-pill ${state.overviewSemesterFilter === 'all' ? 'active' : ''}">
      <span class="cat-icon"><i data-lucide="layout-grid" class="w-4 h-4"></i></span>
      <span>All Semester</span>
    </button>
    ${userData.semesters
      .map(
        (sem) => `
      <button type="button"
              onclick="setOverviewSemesterFilter('${escapeHTML(sem.id)}')"
              class="cat-pill ${state.overviewSemesterFilter === sem.id ? 'active' : ''}">
        <span class="cat-icon"><i data-lucide="folder" class="w-4 h-4"></i></span>
        <span>${escapeHTML(sem.name)}</span>
      </button>
    `
      )
      .join('')}
  `;

  const courseCardsHtml =
    filteredCourses.length > 0
      ? filteredCourses
          .map(({ semester, course }) => {
            const totalCrsTasks = course.tasks.length;
            const pendingCrsTasks = course.tasks.filter((t) => t.status !== 'Selesai').length;
            const doneCrsTasks = totalCrsTasks - pendingCrsTasks;
            return `
              <article class="course-card bg-${escapeHTML(course.color)}"
                       onclick="selectCourse('${escapeHTML(semester.id)}', '${escapeHTML(course.id)}')">
                <div>
                  <div class="card-top">
                    <span class="card-cat">
                      <span class="card-cat-icon"><i data-lucide="map-pin" class="w-3.5 h-3.5"></i></span>
                      <span>${escapeHTML(course.room || course.code || '-')} • ${escapeHTML(semester.name)}</span>
                    </span>
                    <span class="card-rating">
                      ${escapeHTML(course.sks)} SKS
                    </span>
                  </div>
                  <h3 class="card-title">${escapeHTML(course.name)}</h3>
                </div>
                <div class="card-bottom">
                  <span class="truncate max-w-[65%]" title="${escapeHTML(course.lecturer)}">
                    ${escapeHTML(course.lecturer || 'Dosen belum diisi')}
                  </span>
                  <span class="font-semibold text-[#18181B]">
                    ${pendingCrsTasks} aktif / ${doneCrsTasks} selesai
                  </span>
                </div>
              </article>
            `;
          })
          .join('')
      : `
        <div class="col-span-full text-center py-10 px-4 rounded-3xl bg-white border border-dashed border-[#D6CCC7]">
          <p class="text-sm font-semibold text-[#18181B]">Belum ada mata kuliah di pilihan ini.</p>
          <p class="text-xs text-[#6E6A69] mt-1">Gunakan tombol <strong>+</strong> pada salah satu semester di sidebar kiri.</p>
        </div>
      `;

  mainEl.innerHTML = `
    <!-- Header Utama Dashboard -->
    <header class="page-header mb-6">
      <div class="flex flex-wrap items-center justify-between gap-3 mb-2">
        <span class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#EFE7E3] text-xs font-semibold text-[#18181B]">
           <i data-lucide="sparkles" class="w-3.5 h-3.5"></i>
          Halo, ${escapeHTML(userData.displayName)}!
        </span>
        <span class="text-xs font-medium text-[#6E6A69]">
          ${new Date().toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}
        </span>
      </div>
      <h1>Catat Materinya,<br>Kelar Tugasnya</h1>
      <p class="text-sm text-[#6E6A69] max-w-2xl">
        Ruang kerja akademik buat ngatur semester, mata kuliah, tenggat tugas, dan catatan belajarmu.
      </p>
    </header>

    <!-- Statistik Singkat Jumlah Tugas -->
    <section class="grid grid-cols-2 lg:grid-cols-4 gap-3.5 mb-7">
      <div class="bg-white rounded-2xl p-4 border border-[#E5DCD7]">
        <div class="flex items-center justify-between text-xs font-semibold text-[#6E6A69] mb-1">
          <span>Total Tugas</span>
          <i data-lucide="layers" class="w-4 h-4 text-[#18181B]"></i>
        </div>
        <div class="text-2xl font-bold text-[#18181B]">${totalTasks}</div>
        <div class="text-[11px] text-[#6E6A69] mt-1">Progress selesai ${completionPct}%</div>
      </div>
      <div class="bg-[#EFE7E3] rounded-2xl p-4">
        <div class="flex items-center justify-between text-xs font-semibold text-[#57534E] mb-1">
          <span>Belum Mulai</span>
          <i data-lucide="circle-dashed" class="w-4 h-4"></i>
        </div>
        <div class="text-2xl font-bold text-[#18181B]">${countBelum}</div>
        <div class="text-[11px] text-[#6E6A69] mt-1">Menunggu dikerjakan</div>
      </div>
      <div class="bg-[#D3CCF8]/60 rounded-2xl p-4">
        <div class="flex items-center justify-between text-xs font-semibold text-indigo-900 mb-1">
          <span>Dalam Proses</span>
          <i data-lucide="clock" class="w-4 h-4"></i>
        </div>
        <div class="text-2xl font-bold text-[#18181B]">${countProses}</div>
        <div class="text-[11px] text-indigo-950/70 mt-1">Sedang dikerjakan</div>
      </div>
      <div class="bg-[#BCEAD5]/70 rounded-2xl p-4">
        <div class="flex items-center justify-between text-xs font-semibold text-emerald-900 mb-1">
          <span>Selesai</span>
          <i data-lucide="check-circle-2" class="w-4 h-4"></i>
        </div>
        <div class="text-2xl font-bold text-[#18181B]">${countSelesai}</div>
        <div class="text-[11px] text-emerald-950/70 mt-1">Tugas tuntas</div>
      </div>
    </section>

    <!-- Ringkasan Deadline Terdekat -->
    <section class="bg-white rounded-3xl p-5 border border-[#E5DCD7] mb-7 shadow-sm">
      <div class="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div>
          <h2 class="text-base font-bold text-[#18181B] flex items-center gap-2">
            <i data-lucide="flame" class="w-4 h-4 text-rose-500"></i>
            Deadline Terdekat
          </h2>
          <p class="text-xs text-[#6E6A69]">Diurutkan otomatis berdasarkan sisa waktu paling mepet dari seluruh mata kuliah</p>
        </div>
        <label class="inline-flex items-center gap-2 text-xs font-semibold text-[#6E6A69] cursor-pointer select-none">
          <input type="checkbox"
                 id="toggleShowCompletedOverview"
                 ${state.showCompletedInOverview ? 'checked' : ''}
                 onchange="toggleCompletedInOverview(this.checked)"
                 class="rounded border-[#D6CCC7] accent-[#18181B] cursor-pointer">
          <span>Tampilkan tugas selesai</span>
        </label>
      </div>
      <div class="space-y-2.5">
        ${deadlineRowsHtml}
      </div>
    </section>

    <!-- Daftar Mata Kuliah dengan Filter Pill Semester -->
    <section>
      <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
        <h2 class="section-title mb-0">Mata Kuliah Kamu</h2>
      </div>
      <div class="category-list">
        ${semesterPillsHtml}
      </div>
      <div class="course-grid">
        ${courseCardsHtml}
      </div>
    </section>
  `;

  refreshIcons();
}

/**
 * Tampilan Detail Mata Kuliah (Header Matkul + View Switcher + Table/Board View)
 */
function renderCourseDetail(semester, course) {
  const mainEl = document.getElementById('mainContent');
  if (!mainEl) return;

  const totalTasks = course.tasks.length;
  const doneTasks = course.tasks.filter((t) => t.status === 'Selesai').length;

  mainEl.innerHTML = `
    <!-- Breadcrumb Navigasi -->
    <div class="flex flex-wrap items-center justify-between gap-3 mb-4">
      <div class="flex items-center gap-2 text-xs font-semibold text-[#6E6A69]">
        <button type="button" onclick="navigateToOverview()" class="hover:text-[#18181B] inline-flex items-center gap-1 cursor-pointer">
          <i data-lucide="arrow-left" class="w-3.5 h-3.5"></i>
          Overview
        </button>
        <span>/</span>
        <span>${escapeHTML(semester.name)}</span>
        <span>/</span>
        <span class="text-[#18181B]">${escapeHTML(course.name)}</span>
      </div>
      <div class="flex items-center gap-2">
        <button type="button"
                onclick="openCourseModal('${escapeHTML(semester.id)}', '${escapeHTML(course.id)}')"
                class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#EFE7E3] hover:bg-[#E4D8D2] text-xs font-semibold text-[#18181B] cursor-pointer">
          <i data-lucide="pencil" class="w-3.5 h-3.5"></i>
          Edit Matkul
        </button>
        <button type="button"
                onclick="openTaskModal('${escapeHTML(semester.id)}', '${escapeHTML(course.id)}')"
                class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-[#18181B] hover:opacity-90 text-xs font-semibold text-white cursor-pointer">
          <i data-lucide="plus" class="w-3.5 h-3.5"></i>
          Tambah Tugas
        </button>
      </div>
    </div>

    <!-- Header Mata Kuliah -->
    <section class="rounded-3xl p-6 mb-6 bg-${escapeHTML(course.color)} shadow-sm">
      <div class="flex flex-wrap items-start justify-between gap-4">
        <div class="max-w-2xl">
          <div class="flex flex-wrap items-center gap-2 mb-2">
            <span class="px-3 py-1 rounded-full bg-white text-xs font-bold text-[#18181B] inline-flex items-center gap-1.5">
              <i data-lucide="map-pin" class="w-3.5 h-3.5"></i>
              ${escapeHTML(course.room || course.code || '-')} • ${escapeHTML(course.sks)} SKS
            </span>
            <span class="px-3 py-1 rounded-full bg-white/75 text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5">
              <i data-lucide="user-check" class="w-3.5 h-3.5"></i>
              ${escapeHTML(course.lecturer || 'Dosen belum diisi')}
            </span>
          </div>
          <h1 class="text-2xl sm:text-3xl font-bold text-[#18181B] tracking-tight">${escapeHTML(course.name)}</h1>
          <p class="text-sm text-[#18181B]/80 mt-2">
            ${escapeHTML(course.notes || 'Belum ada catatan singkat untuk mata kuliah ini. Klik "Edit Matkul" untuk menambahkan.')}
          </p>
        </div>
        <div class="bg-white/85 rounded-2xl px-4 py-3 text-right shrink-0">
          <div class="text-[11px] font-semibold text-[#6E6A69]">Progres Tugas</div>
          <div class="text-xl font-bold text-[#18181B]">${doneTasks} / ${totalTasks}</div>
          <div class="text-[11px] text-[#6E6A69]">Selesai</div>
        </div>
      </div>
    </section>

    <!-- Toolbar View Switcher (Table View vs Board View) -->
    <section class="bg-white rounded-3xl p-5 border border-[#E5DCD7] shadow-sm">
      <div class="flex flex-wrap items-center justify-between gap-3 mb-5 pb-3 border-b border-[#EFE7E3]">
        <div class="flex items-center gap-1 p-1 rounded-2xl bg-[#FAF6F5] border border-[#E5DCD7]">
          <button type="button"
                  onclick="switchTaskView('table')"
                  class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold transition-colors cursor-pointer ${
                    state.taskViewMode === 'table' ? 'bg-[#18181B] text-white' : 'text-[#6E6A69] hover:text-[#18181B]'
                  }">
            <i data-lucide="table-2" class="w-3.5 h-3.5"></i>
            Table View
          </button>
          <button type="button"
                  onclick="switchTaskView('board')"
                  class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold transition-colors cursor-pointer ${
                    state.taskViewMode === 'board' ? 'bg-[#18181B] text-white' : 'text-[#6E6A69] hover:text-[#18181B]'
                  }">
            <i data-lucide="columns-3" class="w-3.5 h-3.5"></i>
            Board View
          </button>
        </div>

        <div class="text-xs text-[#6E6A69] flex items-center gap-1.5">
          <i data-lucide="panel-right-open" class="w-3.5 h-3.5"></i>
          <span>Klik tugas untuk buka Side-Peek Detail, Catatan & Lampiran</span>
        </div>
      </div>

      <div id="courseTaskContainer">
        ${
          state.taskViewMode === 'board'
            ? renderBoardViewHtml(semester, course)
            : renderTableViewHtml(semester, course)
        }
      </div>
    </section>
  `;

  refreshIcons();
}

/**
 * Menghasilkan HTML untuk Table View ala Database Notion
 */
function renderTableViewHtml(semester, course) {
  if (course.tasks.length === 0) {
    return `
      <div class="text-center py-12 px-4 rounded-2xl bg-[#FAF6F5] border border-dashed border-[#D6CCC7]">
        <p class="text-sm font-semibold text-[#18181B]">Belum ada tugas di mata kuliah ini.</p>
        <p class="text-xs text-[#6E6A69] mt-1 mb-4">Tambahkan tugas pertama agar kamu tidak kelewatan tenggat.</p>
        <button type="button"
                onclick="openTaskModal('${escapeHTML(semester.id)}', '${escapeHTML(course.id)}')"
                class="px-4 py-2 rounded-xl bg-[#18181B] text-white text-xs font-semibold cursor-pointer">
          + Tambah Tugas
        </button>
      </div>
    `;
  }

  // Urutkan berdasarkan deadline terdekat
  const sortedTasks = [...course.tasks].sort((a, b) => {
    const timeA = a.deadline ? new Date(a.deadline).getTime() : Number.MAX_SAFE_INTEGER;
    const timeB = b.deadline ? new Date(b.deadline).getTime() : Number.MAX_SAFE_INTEGER;
    return timeA - timeB;
  });

  const rowsHtml = sortedTasks
    .map((task) => {
      const countdown = getCountdownInfo(task.deadline, task.status);
      const hasNotes = Boolean(task.notes && task.notes.trim().length > 0);
      const linksCount = task.links ? task.links.length : 0;
      const filesCount = task.files ? task.files.length : 0;

      return `
        <tr onclick="openTaskDrawer('${escapeHTML(semester.id)}', '${escapeHTML(course.id)}', '${escapeHTML(task.id)}')"
            class="border-b border-[#EFE7E3] hover:bg-[#FAF6F5] transition-colors cursor-pointer">
          <td class="py-3.5 px-3">
            <div class="font-semibold text-sm text-[#18181B] ${task.status === 'Selesai' ? 'line-through opacity-65' : ''}">
              ${escapeHTML(task.title)}
            </div>
            ${
              hasNotes || linksCount > 0 || filesCount > 0
                ? `<div class="flex items-center gap-2.5 mt-1 text-[11px] text-[#6E6A69]">
                    ${hasNotes ? `<span class="inline-flex items-center gap-1"><i data-lucide="file-text" class="w-3 h-3"></i> Catatan</span>` : ''}
                    ${linksCount > 0 ? `<span class="inline-flex items-center gap-1"><i data-lucide="link-2" class="w-3 h-3"></i> ${linksCount} Link</span>` : ''}
                    ${filesCount > 0 ? `<span class="inline-flex items-center gap-1"><i data-lucide="paperclip" class="w-3 h-3"></i> ${filesCount} File</span>` : ''}
                  </div>`
                : ''
            }
          </td>
          <td class="py-3.5 px-3" onclick="event.stopPropagation()">
            <select aria-label="Status Tugas"
                    onchange="updateTaskField('${escapeHTML(semester.id)}', '${escapeHTML(course.id)}', '${escapeHTML(task.id)}', 'status', this.value)"
                    class="status-badge ${getStatusBadgeClass(task.status)} cursor-pointer focus:outline-none">
              ${STATUS_LIST.map(
                (st) => `<option value="${st}" ${task.status === st ? 'selected' : ''}>${st}</option>`
              ).join('')}
            </select>
          </td>
          <td class="py-3.5 px-3 text-xs text-[#18181B] whitespace-nowrap">
            <span class="inline-flex items-center gap-1.5">
              <i data-lucide="calendar-clock" class="w-3.5 h-3.5 text-[#6E6A69]"></i>
              ${escapeHTML(formatDeadline(task.deadline))}
            </span>
          </td>
          <td class="py-3.5 px-3">
            <span class="countdown-badge ${countdown.className}">
              <i data-lucide="${getCountdownIcon(countdown.className)}" class="w-3 h-3"></i>
              ${escapeHTML(countdown.label)}
            </span>
          </td>
          <td class="py-3.5 px-3">
            <span class="priority-badge ${getPriorityBadgeClass(task.priority)}">
              <i data-lucide="${getPriorityIcon(task.priority)}" class="w-3 h-3"></i>
              ${escapeHTML(task.priority)}
            </span>
          </td>
          <td class="py-3.5 px-3 text-right whitespace-nowrap" onclick="event.stopPropagation()">
            <button type="button"
                    onclick="openTaskModal('${escapeHTML(semester.id)}', '${escapeHTML(course.id)}', '${escapeHTML(task.id)}')"
                    class="p-1.5 rounded-lg hover:bg-[#EFE7E3] text-[#6E6A69] hover:text-[#18181B] cursor-pointer"
                    title="Edit Tugas">
              <i data-lucide="pencil" class="w-3.5 h-3.5"></i>
            </button>
            <button type="button"
                    onclick="confirmDeleteTask('${escapeHTML(semester.id)}', '${escapeHTML(course.id)}', '${escapeHTML(task.id)}')"
                    class="p-1.5 rounded-lg hover:bg-rose-100 text-[#6E6A69] hover:text-rose-600 cursor-pointer"
                    title="Hapus Tugas">
              <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
            </button>
          </td>
        </tr>
      `;
    })
    .join('');

  return `
    <div class="overflow-x-auto">
      <table class="w-full text-left border-collapse min-w-[700px]">
        <thead>
          <tr class="border-b border-[#E5DCD7] text-[11px] font-bold uppercase tracking-wider text-[#6E6A69]">
            <th class="py-2.5 px-3"><span class="inline-flex items-center gap-1.5"><i data-lucide="list-todo" class="w-3.5 h-3.5"></i> Judul Tugas</span></th>
            <th class="py-2.5 px-3"><span class="inline-flex items-center gap-1.5"><i data-lucide="activity" class="w-3.5 h-3.5"></i> Status</span></th>
            <th class="py-2.5 px-3"><span class="inline-flex items-center gap-1.5"><i data-lucide="calendar" class="w-3.5 h-3.5"></i> Deadline</span></th>
            <th class="py-2.5 px-3"><span class="inline-flex items-center gap-1.5"><i data-lucide="timer" class="w-3.5 h-3.5"></i> Hitungan Mundur</span></th>
            <th class="py-2.5 px-3"><span class="inline-flex items-center gap-1.5"><i data-lucide="flag" class="w-3.5 h-3.5"></i> Prioritas</span></th>
            <th class="py-2.5 px-3 text-right">Aksi</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>
    </div>
  `;
}

/**
 * Menghasilkan HTML untuk Board View (Kanban Board dikelompokkan berdasarkan Status)
 */
function renderBoardViewHtml(semester, course) {
  const columnsHtml = STATUS_LIST.map((statusName) => {
    const colTasks = course.tasks
      .filter((t) => t.status === statusName)
      .sort((a, b) => {
        const timeA = a.deadline ? new Date(a.deadline).getTime() : Number.MAX_SAFE_INTEGER;
        const timeB = b.deadline ? new Date(b.deadline).getTime() : Number.MAX_SAFE_INTEGER;
        return timeA - timeB;
      });

    const cardsHtml =
      colTasks.length > 0
        ? colTasks
            .map((task) => {
              const countdown = getCountdownInfo(task.deadline, task.status);
              const linksCount = task.links ? task.links.length : 0;
              const filesCount = task.files ? task.files.length : 0;

              return `
                <article draggable="true"
                         ondragstart="handleTaskDragStart(event, '${escapeHTML(task.id)}')"
                         ondragend="handleTaskDragEnd(event)"
                         onclick="openTaskDrawer('${escapeHTML(semester.id)}', '${escapeHTML(course.id)}', '${escapeHTML(task.id)}')"
                         class="kanban-card bg-white rounded-2xl p-3.5 border border-[#E5DCD7] cursor-pointer space-y-2.5">
                  <div class="flex items-center justify-between gap-2">
                    <span class="priority-badge ${getPriorityBadgeClass(task.priority)}">
                      <i data-lucide="${getPriorityIcon(task.priority)}" class="w-3 h-3"></i>
                      ${escapeHTML(task.priority)}
                    </span>
                    <div class="flex items-center gap-1" onclick="event.stopPropagation()">
                      <button type="button"
                              onclick="openTaskModal('${escapeHTML(semester.id)}', '${escapeHTML(course.id)}', '${escapeHTML(task.id)}')"
                              class="p-1 rounded hover:bg-[#FAF6F5] text-[#6E6A69] hover:text-[#18181B] cursor-pointer"
                              title="Edit Tugas">
                        <i data-lucide="pencil" class="w-3.5 h-3.5"></i>
                      </button>
                      <button type="button"
                              onclick="confirmDeleteTask('${escapeHTML(semester.id)}', '${escapeHTML(course.id)}', '${escapeHTML(task.id)}')"
                              class="p-1 rounded hover:bg-rose-50 text-[#6E6A69] hover:text-rose-600 cursor-pointer"
                              title="Hapus Tugas">
                        <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
                      </button>
                    </div>
                  </div>

                  <h4 class="text-sm font-bold text-[#18181B] leading-snug ${task.status === 'Selesai' ? 'line-through opacity-65' : ''}">
                    ${escapeHTML(task.title)}
                  </h4>

                  <div class="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-[#FAF6F5]">
                    <span class="countdown-badge ${countdown.className}">
                      <i data-lucide="${getCountdownIcon(countdown.className)}" class="w-3 h-3"></i>
                      ${escapeHTML(countdown.label)}
                    </span>
                    <span class="text-[11px] text-[#6E6A69]">${escapeHTML(formatDeadline(task.deadline))}</span>
                  </div>

                  <div class="flex items-center justify-between gap-2 pt-1" onclick="event.stopPropagation()">
                    <div class="flex items-center gap-2 text-[11px] text-[#6E6A69]">
                      ${task.notes ? `<span class="inline-flex items-center gap-0.5"><i data-lucide="file-text" class="w-3 h-3"></i></span>` : ''}
                      ${linksCount > 0 ? `<span class="inline-flex items-center gap-0.5"><i data-lucide="link-2" class="w-3 h-3"></i>${linksCount}</span>` : ''}
                      ${filesCount > 0 ? `<span class="inline-flex items-center gap-0.5"><i data-lucide="paperclip" class="w-3 h-3"></i>${filesCount}</span>` : ''}
                    </div>
                    <select aria-label="Pindah Status"
                            onchange="updateTaskField('${escapeHTML(semester.id)}', '${escapeHTML(course.id)}', '${escapeHTML(task.id)}', 'status', this.value)"
                            class="text-[11px] font-semibold bg-[#FAF6F5] border border-[#E5DCD7] rounded-lg px-2 py-0.5 text-[#18181B] cursor-pointer">
                      ${STATUS_LIST.map(
                        (st) => `<option value="${st}" ${task.status === st ? 'selected' : ''}>${st}</option>`
                      ).join('')}
                    </select>
                  </div>
                </article>
              `;
            })
            .join('')
        : `<div class="text-center py-6 text-xs text-[#6E6A69] italic">Kosong — seret tugas ke sini</div>`;

    return `
      <div class="kanban-col rounded-2xl bg-[#FAF6F5] p-3.5 border border-[#E5DCD7] flex flex-col gap-3 min-h-[280px]"
           ondragover="handleColumnDragOver(event)"
           ondragleave="handleColumnDragLeave(event)"
           ondrop="handleColumnDrop(event, '${escapeHTML(semester.id)}', '${escapeHTML(course.id)}', '${escapeHTML(statusName)}')">
        <div class="flex items-center justify-between">
          <span class="status-badge ${getStatusBadgeClass(statusName)}">
            <i data-lucide="${getStatusIcon(statusName)}" class="w-3.5 h-3.5"></i>
            ${escapeHTML(statusName)}
          </span>
          <span class="text-xs font-bold text-[#6E6A69] bg-white px-2 py-0.5 rounded-full border border-[#E5DCD7]">
            ${colTasks.length}
          </span>
        </div>

        <div class="space-y-2.5 flex-1">
          ${cardsHtml}
        </div>

        <button type="button"
                onclick="openTaskModal('${escapeHTML(semester.id)}', '${escapeHTML(course.id)}', null, '${escapeHTML(statusName)}')"
                class="w-full py-2 rounded-xl border border-dashed border-[#D6CCC7] hover:bg-white text-xs font-semibold text-[#6E6A69] hover:text-[#18181B] transition-colors cursor-pointer flex items-center justify-center gap-1">
          <i data-lucide="plus" class="w-3.5 h-3.5"></i>
          Tambah di ${escapeHTML(statusName)}
        </button>
      </div>
    `;
  }).join('');

  return `<div class="grid grid-cols-1 md:grid-cols-3 gap-4">${columnsHtml}</div>`;
}

// ============================================================================
// 6. SIDE-PEEK DRAWER (DETAIL TUGAS, CATATAN AUTO-SAVE, LINK & FILE)
// ============================================================================

function openTaskDrawer(semesterId, courseId, taskId) {
  state.drawerTaskRef = { semesterId, courseId, taskId };
  renderSidePeekDrawer();

  const drawer = document.getElementById('taskDrawer');
  const backdrop = document.getElementById('drawerBackdrop');
  if (drawer && backdrop) {
    drawer.classList.add('open');
    drawer.setAttribute('aria-hidden', 'false');
    backdrop.classList.add('open');
  }
}

function closeTaskDrawer() {
  state.drawerTaskRef = null;
  const drawer = document.getElementById('taskDrawer');
  const backdrop = document.getElementById('drawerBackdrop');
  if (drawer && backdrop) {
    drawer.classList.remove('open');
    drawer.setAttribute('aria-hidden', 'true');
    backdrop.classList.remove('open');
  }
}

function renderSidePeekDrawer() {
  const body = document.getElementById('taskDrawerBody');
  if (!body || !state.drawerTaskRef) return;

  const { semesterId, courseId, taskId } = state.drawerTaskRef;
  const { semester, course, task } = findTask(semesterId, courseId, taskId);

  if (!semester || !course || !task) {
    closeTaskDrawer();
    return;
  }

  const countdown = getCountdownInfo(task.deadline, task.status);

  const linksHtml =
    task.links && task.links.length > 0
      ? task.links
          .map((lnk) => {
            const safeHref = sanitizeUrl(lnk.url);
            return `
              <div class="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-[#FAF6F5] border border-[#E5DCD7]">
                <a href="${escapeHTML(safeHref || '#')}"
                   target="_blank"
                   rel="noopener noreferrer"
                   class="flex items-center gap-2 min-w-0 flex-1 text-xs font-semibold text-[#18181B] hover:underline">
                  <span class="w-7 h-7 rounded-lg bg-white border border-[#E5DCD7] flex items-center justify-center shrink-0">
                    <i data-lucide="external-link" class="w-3.5 h-3.5 text-blue-600"></i>
                  </span>
                  <div class="min-w-0">
                    <div class="truncate">${escapeHTML(lnk.title || lnk.url)}</div>
                    <div class="text-[11px] font-normal text-[#6E6A69] truncate">${escapeHTML(lnk.url)}</div>
                  </div>
                </a>
                <button type="button"
                        onclick="removeTaskLink('${escapeHTML(lnk.id)}')"
                        class="p-1.5 rounded-lg hover:bg-rose-100 text-[#6E6A69] hover:text-rose-600 cursor-pointer shrink-0"
                        title="Hapus Link">
                  <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
                </button>
              </div>
            `;
          })
          .join('')
      : `<p class="text-xs text-[#6E6A69] italic">Belum ada link referensi.</p>`;

  const filesHtml =
    task.files && task.files.length > 0
      ? task.files
          .map((fl) => {
            const hasContent = Boolean(fl.dataUrl);
            return `
              <div class="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-[#FAF6F5] border border-[#E5DCD7]">
                <div class="flex items-center gap-2.5 min-w-0 flex-1">
                  <span class="w-8 h-8 rounded-lg bg-white border border-[#E5DCD7] flex items-center justify-center shrink-0">
                    <i data-lucide="file" class="w-4 h-4 text-[#18181B]"></i>
                  </span>
                  <div class="min-w-0">
                    <div class="text-xs font-semibold text-[#18181B] truncate">${escapeHTML(fl.name)}</div>
                    <div class="text-[11px] text-[#6E6A69] flex flex-wrap items-center gap-1.5">
                      <span>${escapeHTML(formatFileSize(fl.size))}</span>
                      <span>•</span>
                      <span>${hasContent ? 'Tersimpan (Base64)' : 'Metadata saja (>=500KB)'}</span>
                    </div>
                  </div>
                </div>
                <div class="flex items-center gap-1 shrink-0">
                  ${
                    hasContent
                      ? `
                        <button type="button"
                                onclick="previewTaskFile('${escapeHTML(fl.id)}')"
                                class="p-1.5 rounded-lg hover:bg-white text-[#18181B] cursor-pointer"
                                title="Preview File">
                          <i data-lucide="eye" class="w-3.5 h-3.5"></i>
                        </button>
                        <button type="button"
                                onclick="downloadTaskFile('${escapeHTML(fl.id)}')"
                                class="p-1.5 rounded-lg hover:bg-white text-[#18181B] cursor-pointer"
                                title="Unduh File">
                          <i data-lucide="download" class="w-3.5 h-3.5"></i>
                        </button>
                      `
                      : ''
                  }
                  <button type="button"
                          onclick="removeTaskFile('${escapeHTML(fl.id)}')"
                          class="p-1.5 rounded-lg hover:bg-rose-100 text-[#6E6A69] hover:text-rose-600 cursor-pointer"
                          title="Hapus File">
                    <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
                  </button>
                </div>
              </div>
            `;
          })
          .join('')
      : `<p class="text-xs text-[#6E6A69] italic">Belum ada file terlampir.</p>`;

  body.innerHTML = `
    <!-- Header Drawer -->
    <div class="flex items-center justify-between px-6 py-4 border-b border-[#EFE7E3] bg-[#FAF6F5]/60">
      <div class="flex items-center gap-2 min-w-0">
        <span class="w-2.5 h-2.5 rounded-full shrink-0 dot-${escapeHTML(course.color)}"></span>
        <span class="text-xs font-semibold text-[#6E6A69] truncate">
          ${escapeHTML(semester.name)} / ${escapeHTML(course.name)}
        </span>
      </div>
      <div class="flex items-center gap-1.5 shrink-0">
        <button type="button"
                onclick="confirmDeleteTask('${escapeHTML(semester.id)}', '${escapeHTML(course.id)}', '${escapeHTML(task.id)}')"
                class="p-2 rounded-xl hover:bg-rose-100 text-[#6E6A69] hover:text-rose-600 cursor-pointer"
                title="Hapus Tugas">
          <i data-lucide="trash-2" class="w-4 h-4"></i>
        </button>
        <button type="button"
                onclick="closeTaskDrawer()"
                class="p-2 rounded-xl hover:bg-[#EFE7E3] text-[#18181B] cursor-pointer"
                title="Tutup Panel">
          <i data-lucide="x" class="w-4 h-4"></i>
        </button>
      </div>
    </div>

    <!-- Konten Scrollable Drawer -->
    <div class="flex-1 overflow-y-auto px-6 py-5 space-y-6">
      <!-- Judul Tugas (Editable langsung) -->
      <div>
        <input type="text"
               id="drawerTaskTitleInput"
               value="${escapeHTML(task.title)}"
               onchange="updateTaskField('${escapeHTML(semester.id)}', '${escapeHTML(course.id)}', '${escapeHTML(task.id)}', 'title', this.value)"
               class="w-full text-xl font-bold text-[#18181B] bg-transparent border-b border-transparent focus:border-[#18181B] focus:outline-none pb-1">
        <div class="mt-2 flex flex-wrap items-center gap-2">
          <span class="countdown-badge ${countdown.className}" id="drawerCountdownBadge">
            <i data-lucide="${getCountdownIcon(countdown.className)}" class="w-3 h-3"></i>
            ${escapeHTML(countdown.label)}
          </span>
          <span class="text-xs text-[#6E6A69] inline-flex items-center gap-1">
            <i data-lucide="calendar-clock" class="w-3.5 h-3.5"></i>
            Tenggat: ${escapeHTML(formatDeadline(task.deadline))}
          </span>
        </div>
      </div>

      <!-- Properti Tugas Ala Notion -->
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-3 p-3.5 rounded-2xl bg-[#FAF6F5] border border-[#E5DCD7]">
        <div>
          <label class="flex items-center gap-1 text-[11px] font-bold text-[#6E6A69] mb-1">
            <i data-lucide="activity" class="w-3 h-3"></i>
            Status
          </label>
          <select onchange="updateTaskField('${escapeHTML(semester.id)}', '${escapeHTML(course.id)}', '${escapeHTML(task.id)}', 'status', this.value)"
                  class="w-full px-2.5 py-1.5 rounded-xl bg-white border border-[#E5DCD7] text-xs font-semibold text-[#18181B] cursor-pointer">
            ${STATUS_LIST.map((st) => `<option value="${st}" ${task.status === st ? 'selected' : ''}>${st}</option>`).join('')}
          </select>
        </div>
        <div>
          <label class="flex items-center gap-1 text-[11px] font-bold text-[#6E6A69] mb-1">
            <i data-lucide="flag" class="w-3 h-3"></i>
            Prioritas
          </label>
          <select onchange="updateTaskField('${escapeHTML(semester.id)}', '${escapeHTML(course.id)}', '${escapeHTML(task.id)}', 'priority', this.value)"
                  class="w-full px-2.5 py-1.5 rounded-xl bg-white border border-[#E5DCD7] text-xs font-semibold text-[#18181B] cursor-pointer">
            ${PRIORITY_LIST.map((pr) => `<option value="${pr}" ${task.priority === pr ? 'selected' : ''}>${pr}</option>`).join('')}
          </select>
        </div>
        <div>
          <label class="flex items-center gap-1 text-[11px] font-bold text-[#6E6A69] mb-1">
            <i data-lucide="calendar-clock" class="w-3 h-3"></i>
            Deadline
          </label>
          <input type="datetime-local"
                 value="${escapeHTML(task.deadline || '')}"
                 onchange="updateTaskField('${escapeHTML(semester.id)}', '${escapeHTML(course.id)}', '${escapeHTML(task.id)}', 'deadline', this.value)"
                 class="w-full px-2 py-1.5 rounded-xl bg-white border border-[#E5DCD7] text-[11px] font-semibold text-[#18181B]">
        </div>
      </div>

      <!-- 1. Catatan Tambahan (Auto-save ke localStorage saat diketik) -->
      <div>
        <div class="flex items-center justify-between mb-2">
          <label for="drawerNotesInput" class="text-xs font-bold uppercase tracking-wider text-[#6E6A69] flex items-center gap-1.5">
            <i data-lucide="file-text" class="w-3.5 h-3.5"></i>
            Catatan Tambahan
          </label>
          <span id="drawerNotesSaveStatus" class="text-[11px] font-medium text-emerald-700">Tersimpan otomatis</span>
        </div>
        <textarea id="drawerNotesInput"
                  rows="5"
                  placeholder="Tulis ringkasan materi, poin revisi, atau catatan pengerjaan tugas di sini..."
                  oninput="handleDrawerNotesAutoSave(this.value)"
                  class="w-full p-3.5 rounded-2xl bg-[#FAF6F5] border border-[#E5DCD7] text-sm text-[#18181B] focus:outline-none focus:border-[#18181B] resize-y">${escapeHTML(task.notes || '')}</textarea>
      </div>

      <!-- 2. Lampiran Link Referensi -->
      <div>
        <h4 class="text-xs font-bold uppercase tracking-wider text-[#6E6A69] flex items-center gap-1.5 mb-2.5">
          <i data-lucide="link-2" class="w-3.5 h-3.5"></i>
          Lampiran Link Referensi
        </h4>
        <form onsubmit="handleAddTaskLink(event)" class="grid grid-cols-1 sm:grid-cols-12 gap-2 mb-3">
          <input type="text"
                 id="drawerLinkTitle"
                 placeholder="Judul link (mis. GDrive / Materi)"
                 class="sm:col-span-5 px-3 py-2 rounded-xl bg-[#FAF6F5] border border-[#E5DCD7] text-xs text-[#18181B] focus:outline-none focus:border-[#18181B]">
          <input type="text"
                 id="drawerLinkUrl"
                 required
                 placeholder="https://..."
                 class="sm:col-span-5 px-3 py-2 rounded-xl bg-[#FAF6F5] border border-[#E5DCD7] text-xs text-[#18181B] focus:outline-none focus:border-[#18181B]">
          <button type="submit"
                  class="sm:col-span-2 px-3 py-2 rounded-xl bg-[#18181B] text-white text-xs font-semibold hover:opacity-90 cursor-pointer">
            Tambah
          </button>
        </form>
        <div class="space-y-2">${linksHtml}</div>
      </div>

      <!-- 3. Lampiran File (< 500KB Base64, >= 500KB Metadata aman LocalStorage) -->
      <div>
        <div class="flex items-center justify-between mb-2">
          <h4 class="text-xs font-bold uppercase tracking-wider text-[#6E6A69] flex items-center gap-1.5">
            <i data-lucide="paperclip" class="w-3.5 h-3.5"></i>
            Lampiran File
          </h4>
          <span class="text-[11px] text-[#6E6A69]">Maks. Base64 &lt; 500KB</span>
        </div>
        <label class="flex flex-col items-center justify-center p-4 rounded-2xl border-2 border-dashed border-[#D6CCC7] bg-[#FAF6F5] hover:bg-[#EFE7E3]/60 transition-colors cursor-pointer mb-3 text-center">
          <i data-lucide="upload-cloud" class="w-5 h-5 text-[#18181B] mb-1"></i>
          <span class="text-xs font-semibold text-[#18181B]">Klik untuk unggah file</span>
          <span class="text-[11px] text-[#6E6A69] mt-0.5">File &lt; 500KB bisa di-preview &amp; diunduh; file lebih besar disimpan metadatanya</span>
          <input type="file" multiple onchange="handleUploadTaskFiles(event)" class="hidden">
        </label>
        <div class="space-y-2">${filesHtml}</div>
      </div>
    </div>
  `;

  refreshIcons();
}

/**
 * Auto-save catatan tambahan di Side-Peek Drawer langsung ke localStorage saat diketik
 */
let notesSaveTimer = null;
function handleDrawerNotesAutoSave(newText) {
  if (!state.drawerTaskRef) return;
  const { semesterId, courseId, taskId } = state.drawerTaskRef;
  const { task } = findTask(semesterId, courseId, taskId);
  if (!task) return;

  const statusLabel = document.getElementById('drawerNotesSaveStatus');
  if (statusLabel) {
    statusLabel.textContent = 'Menyimpan...';
    statusLabel.className = 'text-[11px] font-medium text-amber-600';
  }

  task.notes = newText;
  saveDatabase();

  clearTimeout(notesSaveTimer);
  notesSaveTimer = setTimeout(() => {
    if (statusLabel) {
      statusLabel.textContent = 'Tersimpan otomatis';
      statusLabel.className = 'text-[11px] font-medium text-emerald-700';
    }
    // Perbarui indikator catatan pada Table/Board jika sedang di halaman matkul
    if (state.activeView === 'course') {
      renderMainContent();
    }
  }, 250);
}

/**
 * Menambah link referensi ke tugas di dalam Side-Peek Drawer
 */
function handleAddTaskLink(event) {
  event.preventDefault();
  if (!state.drawerTaskRef) return;

  const titleInput = document.getElementById('drawerLinkTitle');
  const urlInput = document.getElementById('drawerLinkUrl');
  const safeUrl = sanitizeUrl(urlInput.value);

  if (!safeUrl) {
    showToast('URL link tidak valid. Gunakan format https://...', 'error');
    return;
  }

  const { semesterId, courseId, taskId } = state.drawerTaskRef;
  const { task } = findTask(semesterId, courseId, taskId);
  if (!task) return;

  if (!Array.isArray(task.links)) task.links = [];
  task.links.push({
    id: generateId('lnk'),
    title: titleInput.value.trim() || new URL(safeUrl).hostname,
    url: safeUrl
  });

  saveDatabase();
  renderSidePeekDrawer();
  renderMainContent();
  showToast('Link referensi ditambahkan.', 'success');
}

function removeTaskLink(linkId) {
  if (!state.drawerTaskRef) return;
  const { semesterId, courseId, taskId } = state.drawerTaskRef;
  const { task } = findTask(semesterId, courseId, taskId);
  if (!task || !Array.isArray(task.links)) return;

  task.links = task.links.filter((l) => l.id !== linkId);
  saveDatabase();
  renderSidePeekDrawer();
  renderMainContent();
}

/**
 * Mengunggah file lampiran:
 * - File < 500KB disimpan sebagai Base64 (bisa preview & unduh)
 * - File >= 500KB disimpan metadata-nya saja agar aman dari batas kuota localStorage
 */
function handleUploadTaskFiles(event) {
  if (!state.drawerTaskRef) return;
  const files = Array.from(event.target.files || []);
  if (files.length === 0) return;

  const { semesterId, courseId, taskId } = state.drawerTaskRef;
  const { task } = findTask(semesterId, courseId, taskId);
  if (!task) return;
  if (!Array.isArray(task.files)) task.files = [];

  files.forEach((file) => {
    if (file.size < MAX_BASE64_FILE_BYTES) {
      const reader = new FileReader();
      reader.onload = (e) => {
        const fileEntry = {
          id: generateId('file'),
          name: file.name,
          type: file.type || 'application/octet-stream',
          size: file.size,
          dataUrl: e.target.result
        };
        task.files.push(fileEntry);

        // Jika penyimpanan gagal karena kuota penuh, fallback simpan metadata saja
        if (!saveDatabase()) {
          fileEntry.dataUrl = null;
          saveDatabase();
        }
        renderSidePeekDrawer();
        renderMainContent();
      };
      reader.readAsDataURL(file);
    } else {
      task.files.push({
        id: generateId('file'),
        name: file.name,
        type: file.type || 'application/octet-stream',
        size: file.size,
        dataUrl: null
      });
      saveDatabase();
      renderSidePeekDrawer();
      renderMainContent();
      showToast(`"${file.name}" >= 500KB, hanya metadata yang disimpan.`, 'warning');
    }
  });

  event.target.value = '';
}

function removeTaskFile(fileId) {
  if (!state.drawerTaskRef) return;
  const { semesterId, courseId, taskId } = state.drawerTaskRef;
  const { task } = findTask(semesterId, courseId, taskId);
  if (!task || !Array.isArray(task.files)) return;

  task.files = task.files.filter((f) => f.id !== fileId);
  saveDatabase();
  renderSidePeekDrawer();
  renderMainContent();
}

function previewTaskFile(fileId) {
  if (!state.drawerTaskRef) return;
  const { semesterId, courseId, taskId } = state.drawerTaskRef;
  const { task } = findTask(semesterId, courseId, taskId);
  const fileObj = task?.files?.find((f) => f.id === fileId);
  if (!fileObj || !fileObj.dataUrl) {
    showToast('Preview hanya tersedia untuk file tersimpan (< 500KB).', 'warning');
    return;
  }

  document.getElementById('previewFileName').textContent = fileObj.name;
  document.getElementById('previewFileMeta').textContent = `${fileObj.type} • ${formatFileSize(fileObj.size)}`;
  const body = document.getElementById('previewFileBody');

  if (fileObj.type.startsWith('image/')) {
    body.innerHTML = `<img src="${fileObj.dataUrl}" alt="${escapeHTML(fileObj.name)}" class="max-h-[65vh] rounded-xl object-contain">`;
  } else if (fileObj.type === 'application/pdf') {
    body.innerHTML = `<iframe src="${fileObj.dataUrl}" class="w-full h-[65vh] rounded-xl border border-[#E5DCD7]"></iframe>`;
  } else if (fileObj.type.startsWith('text/')) {
    // Decode base64 text dengan aman
    try {
      const base64Part = fileObj.dataUrl.split(',')[1] || '';
      const decodedText = decodeURIComponent(escape(atob(base64Part)));
      body.innerHTML = `<pre class="w-full max-h-[60vh] overflow-auto p-4 rounded-xl bg-[#FAF6F5] border border-[#E5DCD7] text-xs text-[#18181B] whitespace-pre-wrap">${escapeHTML(decodedText)}</pre>`;
    } catch {
      body.innerHTML = `<p class="text-xs text-[#6E6A69]">Preview teks tidak didukung. Silakan unduh file.</p>`;
    }
  } else {
    body.innerHTML = `
      <div class="text-center space-y-3">
        <p class="text-xs text-[#6E6A69]">Format file ini tidak memiliki preview langsung di browser.</p>
        <button type="button" onclick="downloadTaskFile('${escapeHTML(fileObj.id)}')" class="px-4 py-2 rounded-xl bg-[#18181B] text-white text-xs font-semibold cursor-pointer">
          Unduh File
        </button>
      </div>
    `;
  }

  openModal('modalFilePreview');
}

function downloadTaskFile(fileId) {
  if (!state.drawerTaskRef) return;
  const { semesterId, courseId, taskId } = state.drawerTaskRef;
  const { task } = findTask(semesterId, courseId, taskId);
  const fileObj = task?.files?.find((f) => f.id === fileId);
  if (!fileObj || !fileObj.dataUrl) return;

  const link = document.createElement('a');
  link.href = fileObj.dataUrl;
  link.download = fileObj.name;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

// ============================================================================
// 7. OPERASI CRUD (SEMESTER, MATA KULIAH, TUGAS) & DRAG-AND-DROP
// ============================================================================

function toggleSemesterDropdown(semesterId) {
  if (state.expandedSemesters.has(semesterId)) {
    state.expandedSemesters.delete(semesterId);
  } else {
    state.expandedSemesters.add(semesterId);
  }
  renderSidebar();
}

function navigateToOverview() {
  state.activeView = 'overview';
  state.selectedSemesterId = null;
  state.selectedCourseId = null;
  closeMobileSidebar();
  renderAll();
}

function selectCourse(semesterId, courseId) {
  state.activeView = 'course';
  state.selectedSemesterId = semesterId;
  state.selectedCourseId = courseId;
  state.expandedSemesters.add(semesterId);
  closeMobileSidebar();
  renderAll();
}

function setOverviewSemesterFilter(semesterId) {
  state.overviewSemesterFilter = semesterId;
  renderMainContent();
}

function toggleCompletedInOverview(checked) {
  state.showCompletedInOverview = checked;
  renderMainContent();
}

function switchTaskView(mode) {
  state.taskViewMode = mode;
  renderMainContent();
}

/**
 * Mengubah field tugas secara langsung (misalnya Status di Table/Board/Drawer)
 */
function updateTaskField(semesterId, courseId, taskId, field, value) {
  const { task } = findTask(semesterId, courseId, taskId);
  if (!task) return;

  if (field === 'title' && !value.trim()) {
    renderSidePeekDrawer();
    return;
  }

  task[field] = field === 'title' ? value.trim() : value;
  saveDatabase();
  renderSidebar();
  renderMainContent();

  if (
    state.drawerTaskRef &&
    state.drawerTaskRef.taskId === taskId &&
    state.drawerTaskRef.courseId === courseId
  ) {
    renderSidePeekDrawer();
  }
}

// --- Drag & Drop Board View ---
function handleTaskDragStart(event, taskId) {
  state.draggedTaskId = taskId;
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', taskId);
}

function handleTaskDragEnd() {
  state.draggedTaskId = null;
  document.querySelectorAll('.kanban-col.drag-over').forEach((el) => el.classList.remove('drag-over'));
}

function handleColumnDragOver(event) {
  event.preventDefault();
  event.currentTarget.classList.add('drag-over');
}

function handleColumnDragLeave(event) {
  event.currentTarget.classList.remove('drag-over');
}

function handleColumnDrop(event, semesterId, courseId, targetStatus) {
  event.preventDefault();
  event.currentTarget.classList.remove('drag-over');
  const taskId = state.draggedTaskId || event.dataTransfer.getData('text/plain');
  if (!taskId) return;

  updateTaskField(semesterId, courseId, taskId, 'status', targetStatus);
  showToast(`Status tugas dipindah ke "${targetStatus}"`, 'success');
}

// ============================================================================
// 8. MODAL CONTROLLERS (SEMESTER, MATKUL, TUGAS, KONFIRMASI)
// ============================================================================

function openModal(modalId) {
  const modal = document.getElementById(modalId);
  if (!modal) return;
  modal.classList.remove('hidden');
  modal.classList.add('flex');
}

function closeModal(modalId) {
  const modal = document.getElementById(modalId);
  if (!modal) return;
  modal.classList.add('hidden');
  modal.classList.remove('flex');
}

function openConfirmModal(title, message, onConfirm) {
  document.getElementById('confirmTitle').textContent = title;
  document.getElementById('confirmMessage').textContent = message;
  state.confirmCallback = onConfirm;
  openModal('modalConfirm');
}

// --- Modal Semester ---
function openSemesterModal(semesterId = null) {
  const idInput = document.getElementById('semesterIdInput');
  const nameInput = document.getElementById('semesterNameInput');
  const titleEl = document.getElementById('modalSemesterTitle');

  if (semesterId) {
    const sem = findSemester(semesterId);
    if (!sem) return;
    titleEl.textContent = 'Edit Nama Semester';
    idInput.value = sem.id;
    nameInput.value = sem.name;
  } else {
    titleEl.textContent = 'Tambah Semester';
    idInput.value = '';
    nameInput.value = '';
  }

  openModal('modalSemester');
  setTimeout(() => nameInput.focus(), 50);
}

function handleSemesterFormSubmit(event) {
  event.preventDefault();
  const userData = getCurrentUserData();
  if (!userData) return;

  const semId = document.getElementById('semesterIdInput').value;
  const name = document.getElementById('semesterNameInput').value.trim();
  if (!name) return;

  if (semId) {
    const sem = findSemester(semId);
    if (sem) sem.name = name;
    showToast('Nama semester diperbarui.', 'success');
  } else {
    const newSem = {
      id: generateId('sem'),
      name,
      courses: []
    };
    userData.semesters.push(newSem);
    state.expandedSemesters.add(newSem.id);
    showToast(`"${name}" ditambahkan.`, 'success');
  }

  saveDatabase();
  closeModal('modalSemester');
  renderAll();
}

function confirmDeleteSemester(semesterId) {
  const sem = findSemester(semesterId);
  if (!sem) return;
  openConfirmModal(
    'Hapus Semester',
    `Hapus "${sem.name}" beserta seluruh mata kuliah dan tugas di dalamnya?`,
    () => {
      const userData = getCurrentUserData();
      userData.semesters = userData.semesters.filter((s) => s.id !== semesterId);
      if (state.selectedSemesterId === semesterId) {
        state.activeView = 'overview';
        state.selectedSemesterId = null;
        state.selectedCourseId = null;
      }
      if (state.overviewSemesterFilter === semesterId) {
        state.overviewSemesterFilter = 'all';
      }
      if (state.drawerTaskRef?.semesterId === semesterId) {
        closeTaskDrawer();
      }
      saveDatabase();
      renderAll();
      showToast('Semester dihapus.', 'success');
    }
  );
}

// --- Modal Mata Kuliah ---
function openCourseModal(semesterId, courseId = null) {
  const semIdInput = document.getElementById('courseSemesterIdInput');
  const crsIdInput = document.getElementById('courseIdInput');
  const nameInput = document.getElementById('courseNameInput');
  const roomInput = document.getElementById('courseRoomInput');
  const sksInput = document.getElementById('courseSksInput');
  const lecturerInput = document.getElementById('courseLecturerInput');
  const notesInput = document.getElementById('courseNotesInput');
  const titleEl = document.getElementById('modalCourseTitle');

  semIdInput.value = semesterId;

  if (courseId) {
    const { course } = findCourse(semesterId, courseId);
    if (!course) return;
    titleEl.textContent = 'Edit Mata Kuliah';
    crsIdInput.value = course.id;
    nameInput.value = course.name;
    roomInput.value = course.room || course.code || '';
    sksInput.value = course.sks;
    lecturerInput.value = course.lecturer || '';
    notesInput.value = course.notes || '';
    const radio = document.querySelector(`input[name="courseColor"][value="${course.color}"]`);
    if (radio) radio.checked = true;
  } else {
    titleEl.textContent = 'Tambah Mata Kuliah';
    crsIdInput.value = '';
    nameInput.value = '';
    roomInput.value = '';
    sksInput.value = '3';
    lecturerInput.value = '';
    notesInput.value = '';
    const defaultRadio = document.querySelector('input[name="courseColor"][value="pink"]');
    if (defaultRadio) defaultRadio.checked = true;
  }

  openModal('modalCourse');
  setTimeout(() => nameInput.focus(), 50);
}

function handleCourseFormSubmit(event) {
  event.preventDefault();
  const semesterId = document.getElementById('courseSemesterIdInput').value;
  const courseId = document.getElementById('courseIdInput').value;
  const sem = findSemester(semesterId);
  if (!sem) return;

  const selectedColor =
    document.querySelector('input[name="courseColor"]:checked')?.value || 'pink';

  const payload = {
    name: document.getElementById('courseNameInput').value.trim(),
    room: document.getElementById('courseRoomInput').value.trim(),
    sks: Number(document.getElementById('courseSksInput').value) || 3,
    lecturer: document.getElementById('courseLecturerInput').value.trim(),
    color: selectedColor,
    notes: document.getElementById('courseNotesInput').value.trim()
  };

  if (!payload.name) return;

  if (courseId) {
    const { course } = findCourse(semesterId, courseId);
    if (course) Object.assign(course, payload);
    showToast('Mata kuliah diperbarui.', 'success');
  } else {
    const newCourse = {
      id: generateId('crs'),
      ...payload,
      tasks: []
    };
    sem.courses.push(newCourse);
    state.expandedSemesters.add(semesterId);
    showToast(`Matkul "${payload.name}" ditambahkan.`, 'success');
  }

  saveDatabase();
  closeModal('modalCourse');
  renderAll();
}

function confirmDeleteCourse(semesterId, courseId) {
  const { semester, course } = findCourse(semesterId, courseId);
  if (!semester || !course) return;

  openConfirmModal(
    'Hapus Mata Kuliah',
    `Hapus "${course.name}" beserta seluruh tugasnya dari ${semester.name}?`,
    () => {
      semester.courses = semester.courses.filter((c) => c.id !== courseId);
      if (state.selectedCourseId === courseId) {
        state.activeView = 'overview';
        state.selectedSemesterId = null;
        state.selectedCourseId = null;
      }
      if (state.drawerTaskRef?.courseId === courseId) {
        closeTaskDrawer();
      }
      saveDatabase();
      renderAll();
      showToast('Mata kuliah dihapus.', 'success');
    }
  );
}

// --- Modal Tugas ---
function openTaskModal(semesterId, courseId, taskId = null, defaultStatus = 'Belum Mulai') {
  document.getElementById('taskSemesterIdInput').value = semesterId;
  document.getElementById('taskCourseIdInput').value = courseId;

  const idInput = document.getElementById('taskIdInput');
  const titleInput = document.getElementById('taskTitleInput');
  const statusInput = document.getElementById('taskStatusInput');
  const priorityInput = document.getElementById('taskPriorityInput');
  const deadlineInput = document.getElementById('taskDeadlineInput');
  const modalTitle = document.getElementById('modalTaskTitle');

  if (taskId) {
    const { task } = findTask(semesterId, courseId, taskId);
    if (!task) return;
    modalTitle.textContent = 'Edit Tugas';
    idInput.value = task.id;
    titleInput.value = task.title;
    statusInput.value = task.status;
    priorityInput.value = task.priority;
    deadlineInput.value = task.deadline || '';
  } else {
    modalTitle.textContent = 'Tambah Tugas';
    idInput.value = '';
    titleInput.value = '';
    statusInput.value = STATUS_LIST.includes(defaultStatus) ? defaultStatus : 'Belum Mulai';
    priorityInput.value = 'Sedang';

    // Default deadline: 3 hari dari sekarang pukul 23:59
    const defaultDate = new Date();
    defaultDate.setDate(defaultDate.getDate() + 3);
    const yyyy = defaultDate.getFullYear();
    const mm = String(defaultDate.getMonth() + 1).padStart(2, '0');
    const dd = String(defaultDate.getDate()).padStart(2, '0');
    deadlineInput.value = `${yyyy}-${mm}-${dd}T23:59`;
  }

  openModal('modalTask');
  setTimeout(() => titleInput.focus(), 50);
}

function handleTaskFormSubmit(event) {
  event.preventDefault();
  const semesterId = document.getElementById('taskSemesterIdInput').value;
  const courseId = document.getElementById('taskCourseIdInput').value;
  const taskId = document.getElementById('taskIdInput').value;

  const { course } = findCourse(semesterId, courseId);
  if (!course) return;

  const title = document.getElementById('taskTitleInput').value.trim();
  const status = document.getElementById('taskStatusInput').value;
  const priority = document.getElementById('taskPriorityInput').value;
  const deadline = document.getElementById('taskDeadlineInput').value;

  if (!title) return;

  if (taskId) {
    const { task } = findTask(semesterId, courseId, taskId);
    if (task) {
      task.title = title;
      task.status = status;
      task.priority = priority;
      task.deadline = deadline;
    }
    showToast('Tugas diperbarui.', 'success');
  } else {
    course.tasks.push({
      id: generateId('tsk'),
      title,
      status,
      priority,
      deadline,
      notes: '',
      links: [],
      files: []
    });
    showToast('Tugas baru ditambahkan.', 'success');
  }

  saveDatabase();
  closeModal('modalTask');
  renderAll();
  if (state.drawerTaskRef?.taskId === taskId) {
    renderSidePeekDrawer();
  }
}

function confirmDeleteTask(semesterId, courseId, taskId) {
  const { course, task } = findTask(semesterId, courseId, taskId);
  if (!course || !task) return;

  openConfirmModal(
    'Hapus Tugas',
    `Yakin ingin menghapus tugas "${task.title}"?`,
    () => {
      course.tasks = course.tasks.filter((t) => t.id !== taskId);
      if (state.drawerTaskRef?.taskId === taskId) {
        closeTaskDrawer();
      }
      saveDatabase();
      renderAll();
      showToast('Tugas dihapus.', 'success');
    }
  );
}

// ============================================================================
// 9. RESPONSIVE MOBILE SIDEBAR & RENDER KESELURUHAN
// ============================================================================

function openMobileSidebar() {
  document.getElementById('sidebar')?.classList.add('mobile-open');
  document.getElementById('mobileSidebarBackdrop')?.classList.add('open');
}

function closeMobileSidebar() {
  document.getElementById('sidebar')?.classList.remove('mobile-open');
  document.getElementById('mobileSidebarBackdrop')?.classList.remove('open');
}

function renderAll() {
  renderSidebar();
  renderMainContent();
}

// ============================================================================
// 10. INISIALISASI EVENT LISTENER & BOOTSTRAP APLIKASI
// ============================================================================

function bindStaticEvents() {
  // Logout
  document.getElementById('btnLogout')?.addEventListener('click', handleLogout);

  // Navigasi Overview
  document.getElementById('navOverview')?.addEventListener('click', navigateToOverview);
  document.getElementById('btnMobileOverview')?.addEventListener('click', navigateToOverview);

  // Tombol Tambah Semester
  document.getElementById('btnAddSemester')?.addEventListener('click', () => openSemesterModal());

  // Export & Import JSON
  document.getElementById('btnExportJSON')?.addEventListener('click', exportUserDataJSON);
  document.getElementById('btnImportJSON')?.addEventListener('click', () => {
    document.getElementById('inputImportJSON')?.click();
  });
  document.getElementById('inputImportJSON')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) importUserDataJSON(file);
    e.target.value = '';
  });

  // Form Submit Handlers
  document.getElementById('formSemester')?.addEventListener('submit', handleSemesterFormSubmit);
  document.getElementById('formCourse')?.addEventListener('submit', handleCourseFormSubmit);
  document.getElementById('formTask')?.addEventListener('submit', handleTaskFormSubmit);

  // Modal Close Buttons & Backdrop Click
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.getAttribute('data-close-modal')));
  });

  ['modalSemester', 'modalCourse', 'modalTask', 'modalConfirm', 'modalFilePreview'].forEach((id) => {
    document.getElementById(id)?.addEventListener('click', (e) => {
      if (e.target.id === id) closeModal(id);
    });
  });

  // Modal Konfirmasi Hapus
  document.getElementById('btnCancelConfirm')?.addEventListener('click', () => {
    state.confirmCallback = null;
    closeModal('modalConfirm');
  });
  document.getElementById('btnOkConfirm')?.addEventListener('click', () => {
    const cb = state.confirmCallback;
    state.confirmCallback = null;
    closeModal('modalConfirm');
    if (typeof cb === 'function') cb();
  });

  // Side-Peek Drawer Backdrop
  document.getElementById('drawerBackdrop')?.addEventListener('click', closeTaskDrawer);

  // Mobile Sidebar Toggle
  document.getElementById('btnMobileMenu')?.addEventListener('click', openMobileSidebar);
  document.getElementById('btnCloseMobileMenu')?.addEventListener('click', closeMobileSidebar);
  document.getElementById('mobileSidebarBackdrop')?.addEventListener('click', closeMobileSidebar);

  // Tutup Drawer / Modal dengan tombol Escape
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeTaskDrawer();
      ['modalSemester', 'modalCourse', 'modalTask', 'modalConfirm', 'modalFilePreview'].forEach(closeModal);
      closeMobileSidebar();
    }
  });
}

/**
 * Titik masuk utama aplikasi saat DOM selesai dimuat
 */
document.addEventListener('DOMContentLoaded', async () => {
  state.authUser = getLoggedInUser();
  if (!state.authUser) {
    window.location.replace('pages/login.html');
    return;
  }

  bindStaticEvents();
  await initDatabase();
  renderAll();
});
