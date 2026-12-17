/**
 * Smart Homework Alert - Google Apps Script Web App
 * สถานศึกษา: โรงเรียนแก่งคอย
 * กลุ่มทดลอง: นักเรียนชั้นมัธยมศึกษาปีที่ 2/2 ภาคเรียนที่ 2 ปีการศึกษา 2569
 *
 * การเชื่อมต่อฐานข้อมูล Google Sheets (ไม่ต้องกำหนด SPREADSHEET_ID):
 * 1) หากเปิดผ่าน Google Sheet > Extensions > Apps Script ระบบจะใช้ไฟล์นั้นอัตโนมัติ
 * 2) หากสร้างแบบ Standalone Script ระบบจะสร้างไฟล์ Google Sheet ฐานข้อมูลให้อัตโนมัติในการรันครั้งแรก
 * 3) (ทางเลือก) หากต้องการชี้ไปไฟล์เดิมแบบเจาะจง สามารถกำหนด SPREADSHEET_ID ใน Script Properties ได้
 *
 * Script Properties ที่แนะนำ:
 * - ADVISOR_EMAILS       : อีเมลครูที่ปรึกษา (คั่นด้วย comma)
 * - ADMIN_EMAILS         : อีเมลผู้ดูแลระบบ (คั่นด้วย comma)
 * - TELEGRAM_BOT_TOKEN   : Bot Token จาก @BotFather (ห้ามใส่ในชีตหรือ HTML)
 * - ADVISOR_INIT_PIN     : (ทางเลือก) PIN เริ่มต้นสำหรับครูที่ปรึกษา กรณี Deploy แบบไม่เปิดเผยอีเมลผู้ใช้
 */

const APP = {
  TITLE: 'Smart Homework Alert',
  THAI_TITLE: 'ระบบติดตามและแจ้งเตือนการบ้านนักเรียนผ่าน Telegram',
  DEFAULT_SCHOOL: 'โรงเรียนแก่งคอย',
  DEFAULT_GRADE: 'ม.2',
  DEFAULT_CLASS: 'ม.2/2',
  DEFAULT_YEAR: '2569',
  DEFAULT_SEMESTER: '2',
  TIMEZONE: 'Asia/Bangkok',
  SESSION_TTL_SEC: 21600, // 6 ชั่วโมง
  SHEETS: {
    SETTINGS: 'Settings',
    STUDENTS: 'Students',
    SCHEDULE: 'ClassSchedule',
    TEACHERS: 'Teachers',
    SUBJECTS: 'Subjects',
    HOMEWORK: 'Homework',
    SUBMISSIONS: 'SubmissionStatus',
    NOTIFICATIONS: 'NotificationLog',
    AUDIT: 'AuditLog'
  },
  ADVISOR_SETTING_KEYS: [
    'SchoolName', 'SchoolEnglishName', 'SchoolMotto', 'SchoolFooterInfo',
    'GradeLevel', 'ClassRoom', 'AcademicYear', 'Semester', 'AdvisorNames',
    'TelegramNotifyMode', 'TelegramGroupChatID', 'GroupPrivacyMode',
    'DailySummaryEnabled', 'DailySummaryTime',
    'NewHomeworkAlert', 'HomeworkConfirmedAlert', 'SubmissionStatusAlert', 'LateHomeworkAlert',
    'AllowLeaderEditBeforeConfirm',
    'TplNewHomework', 'TplHomeworkConfirmed', 'TplSubmissionStatus', 'TplLateHomework', 'TplDailySummary'
  ]
};

// Request-scoped context สำหรับแนบข้อมูลอุปกรณ์/IP ใน Google Apps Script execution ปัจจุบัน
let CURRENT_LOG_CONTEXT_ = null;

// ============================================================================
// 1. WEB APP ENTRY POINTS & TELEGRAM WEBHOOK
// ============================================================================

function doGet(e) {
  return HtmlService.createTemplateFromFile('Index')
    .evaluate()
    .setTitle(APP.TITLE + ' · ' + APP.DEFAULT_SCHOOL)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function include(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return ContentService.createTextOutput('OK');
    }
    const update = JSON.parse(e.postData.contents);
    handleTelegramUpdate_(update);
  } catch (err) {
    safeLogError_('doPost', err);
  }
  return ContentService.createTextOutput('OK');
}

// ============================================================================
// 2. INITIALIZATION, AUTHENTICATION & SERVER-SIDE RBAC
// ============================================================================

function getInitialData(sessionToken, clientMeta) {
  const ss = getSpreadsheet_();
  ensureRequiredSheets_(ss);
  setCurrentLogContext_(clientMeta, sessionToken);
  const settings = getSettings_();
  const user = resolveUserContext_(sessionToken);

  const response = {
    appTitle: APP.TITLE,
    thaiTitle: APP.THAI_TITLE,
    user: {
      authenticated: user.authenticated,
      userId: user.userId,
      email: user.email,
      role: user.role,
      displayName: user.displayName,
      classRoom: user.classRoom || settings.ClassRoom || APP.DEFAULT_CLASS,
      teacherId: user.teacherId || '',
      canVerifySubmissions: Boolean(user.canVerifySubmissions),
      sessionToken: user.sessionToken || ''
    },
    settings: filterPublicSettings_(settings, user.role),
    schoolLogoDataUrl: getSchoolLogoData_(),
    schoolBuildingDataUrl: getSchoolMediaData_('building'),
    botConfigured: Boolean(getTelegramToken_()),
    counts: null,
    todaySchedule: []
  };

  if (user.authenticated) {
    const activeClass = settings.ClassRoom || APP.DEFAULT_CLASS;
    const activeYear = String(settings.AcademicYear || APP.DEFAULT_YEAR);
    const activeSem = String(settings.Semester || APP.DEFAULT_SEMESTER);
    const students = getValidStudents_(ss, activeClass, false);
    const schedule = getValidSchedule_(ss, activeYear, activeSem, activeClass);
    const homework = getValidHomework_(ss, activeYear, activeSem, activeClass);

    response.counts = {
      students: students.filter(s => s.StudentStatus !== 'INACTIVE').length,
      schedule: schedule.length,
      homework: homework.filter(h => h.Status !== 'CANCELLED').length
    };
    response.todaySchedule = getTodaySchedule_(activeYear, activeSem, activeClass);
    if (user.role === 'ADMIN' || user.role === 'ADVISOR') {
      response.spreadsheet = {
        name: typeof ss.getName === 'function' ? ss.getName() : '',
        url: typeof ss.getUrl === 'function' ? ss.getUrl() : ''
      };
    }
  }

  return response;
}

function loginWithPin(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('ข้อมูลเข้าสู่ระบบไม่ถูกต้อง');
  }
  const clientMeta = payload.clientMeta && typeof payload.clientMeta === 'object' ? payload.clientMeta : null;
  setCurrentLogContext_(clientMeta, '');
  const roleHint = cleanStr_(payload.roleHint).toUpperCase();
  const identifier = cleanStr_(payload.identifier);
  const pin = String(payload.pin == null ? '' : payload.pin).trim();
  if (!identifier || !pin) {
    throw new Error('กรุณากรอกรหัสผู้ใช้และรหัสผ่าน (PIN)');
  }

  const ss = getSpreadsheet_();
  ensureRequiredSheets_(ss);
  const settings = getSettings_();
  const defaultClass = settings.ClassRoom || APP.DEFAULT_CLASS;

  const creds = getCredentialStore_();
  let matched = null;

  // 1. ตรวจสอบบัญชีจาก Script Properties Credential Store ก่อน (เช่น แอดมินห้อง หรือ PIN ที่ตั้งไว้)
  Object.keys(creds).forEach(key => {
    const rec = creds[key];
    if (!rec || !rec.active) return;
    if (roleHint && rec.role !== roleHint && !(roleHint === 'ADVISOR' && rec.role === 'ADMIN')) return;
    const idMatch = (rec.identifier || '').toLowerCase() === identifier.toLowerCase() ||
      (rec.refId || '').toLowerCase() === identifier.toLowerCase();
    if (idMatch && verifySecret_(pin, rec.salt, rec.hash)) {
      matched = rec;
    }
  });

  // 2. ตรวจสอบจากชีต Teachers (teacherId + password) โดยตรง
  if (!matched && (!roleHint || ['TEACHER', 'ADVISOR', 'ADMIN'].includes(roleHint))) {
    const tMatch = findTeacherByEmailOrId_(ss, identifier);
    if (tMatch) {
      if (tMatch.status !== 'ACTIVE') {
        throw new Error('บัญชีครูถูกระงับการใช้งาน');
      }
      if (verifySheetPassword_(pin, tMatch.password)) {
        const flags = resolveTeacherRoleFlags_(tMatch.role);
        const roleAllowed = !roleHint ||
          (roleHint === flags.systemRole) ||
          (roleHint === 'ADVISOR' && flags.systemRole === 'ADMIN') ||
          (roleHint === 'TEACHER' && flags.canVerifySubmissions);
        if (roleAllowed) {
          matched = {
            userId: tMatch.teacherId,
            identifier: tMatch.teacherId,
            role: roleHint === 'TEACHER' && flags.canVerifySubmissions ? 'TEACHER' : flags.systemRole,
            refId: tMatch.teacherId,
            classRoom: defaultClass,
            displayName: tMatch.Name || tMatch.teacherId
          };
        }
      }
    }
  }

  // 3. Fallback สำหรับ ADVISOR_INIT_PIN ใน Script Properties
  if (!matched && (roleHint === 'ADVISOR' || roleHint === 'ADMIN' || !roleHint)) {
    const initPin = PropertiesService.getScriptProperties().getProperty('ADVISOR_INIT_PIN') || '';
    const advisors = getEmailList_('ADVISOR_EMAILS');
    const admins = getEmailList_('ADMIN_EMAILS');
    const lowerId = identifier.toLowerCase();
    const isAdminEmail = admins.includes(lowerId);
    const isAdvisorEmail = advisors.includes(lowerId);
    if (initPin && pin === initPin && (isAdminEmail || isAdvisorEmail)) {
      const teacherMatch = findTeacherByEmailOrId_(ss, lowerId);
      matched = {
        userId: lowerId,
        identifier: lowerId,
        role: isAdminEmail ? 'ADMIN' : 'ADVISOR',
        refId: teacherMatch ? teacherMatch.teacherId : '',
        classRoom: defaultClass,
        displayName: teacherMatch ? (teacherMatch.Name || teacherMatch.teacherId) : identifier
      };
    }
  }

  if (!matched) {
    recordActivityLog({
      actorId: identifier || 'GUEST',
      action: 'LOGIN_FAILED',
      tableName: 'Auth',
      recordId: identifier,
      oldValue: '',
      newValue: 'roleHint=' + roleHint,
      clientMeta: clientMeta
    });
    throw new Error('รหัสผู้ใช้หรือรหัสผ่านไม่ถูกต้อง หรือบัญชีถูกระงับ');
  }

  // ตรวจสอบสถานะล่าสุดใน Sheets เพื่อความถูกต้องแบบ Real-time
  let canVerifySubmissions = false;
  let teacherId = '';
  let displayName = matched.displayName || matched.identifier;

  if (matched.role === 'TEACHER' || matched.role === 'ADVISOR' || matched.role === 'ADMIN') {
    const teacher = matched.refId
      ? findTeacherByEmailOrId_(ss, matched.refId)
      : findTeacherByEmailOrId_(ss, matched.identifier);
    if (matched.role === 'TEACHER') {
      if (!teacher || teacher.status !== 'ACTIVE') {
        throw new Error('บัญชีครูผู้สอนถูกระงับหรือไม่พบในระบบ');
      }
      teacherId = teacher.teacherId;
      displayName = teacher.Name || teacher.teacherId;
      canVerifySubmissions = true;
    } else if (teacher && teacher.status === 'ACTIVE') {
      teacherId = teacher.teacherId;
      displayName = teacher.Name || displayName;
      canVerifySubmissions = resolveTeacherRoleFlags_(teacher.role).canVerifySubmissions;
    }
  }

  if (matched.role === 'CLASS_LEADER') {
    const student = findStudentById_(ss, matched.refId);
    if (!student || student.StudentStatus === 'INACTIVE') {
      throw new Error('บัญชีแอดมินห้องถูกระงับหรือไม่พบข้อมูลนักเรียน');
    }
    displayName = formatStudentName_(student);
  }

  const meta = extractClientMeta_(clientMeta, '');
  const session = createServerSession_({
    userId: matched.userId || matched.identifier,
    email: matched.identifier.includes('@') ? matched.identifier : '',
    role: matched.role,
    displayName: displayName,
    classRoom: matched.classRoom || defaultClass,
    teacherId: teacherId,
    canVerifySubmissions: canVerifySubmissions,
    clientIp: meta.ip,
    userAgent: meta.userAgent
  });

  recordActivityLog({
    actorId: session.userId,
    action: 'LOGIN_SUCCESS',
    tableName: 'Auth',
    recordId: session.userId,
    oldValue: '',
    newValue: 'role=' + session.role,
    clientMeta: meta,
    sessionToken: session.sessionToken
  });
  return { ok: true, sessionToken: session.sessionToken, user: session };
}

function logoutSession(sessionToken, clientMeta) {
  let activeSess = null;
  try {
    if (sessionToken) {
      activeSess = getServerSession_(sessionToken);
    }
  } catch (e) {
    safeLogError_('logoutSession.getServerSession_', e);
  }
  const mergedMeta = extractClientMeta_(clientMeta, sessionToken);
  if (!mergedMeta.ip && activeSess && activeSess.clientIp) mergedMeta.ip = cleanStr_(activeSess.clientIp).slice(0, 64);
  if (!mergedMeta.userAgent && activeSess && activeSess.userAgent) mergedMeta.userAgent = cleanStr_(activeSess.userAgent).slice(0, 300);
  setCurrentLogContext_(mergedMeta, sessionToken);

  if (sessionToken) {
    destroyServerSession_(sessionToken);
  }

  const actorId = (activeSess && (activeSess.userId || activeSess.email)) || Session.getActiveUser().getEmail() || '';
  recordActivityLog({
    actorId: actorId || 'USER',
    action: 'LOGOUT',
    tableName: 'Auth',
    recordId: actorId || '-',
    oldValue: '',
    newValue: activeSess && activeSess.role ? ('role=' + activeSess.role) : 'session_closed',
    clientMeta: mergedMeta
  });
  return { ok: true };
}

function resolveUserContext_(sessionToken) {
  // 1. ตรวจสอบ Session Token ที่ฝั่ง Server ออกให้ก่อน
  if (sessionToken) {
    const sess = getServerSession_(sessionToken);
    if (sess && sess.authenticated) {
      setCurrentLogContext_({
        ip: sess.clientIp || '',
        userAgent: sess.userAgent || ''
      }, sessionToken);
      return sess;
    }
  }

  // 2. ตรวจสอบ Google Account Email (กรณี Deploy แบบเห็นอีเมลใน Domain)
  const email = (Session.getActiveUser().getEmail() || '').trim().toLowerCase();
  if (!email) {
    return { authenticated: false, userId: '', email: '', role: 'GUEST', displayName: 'ผู้เยี่ยมชม' };
  }

  const ss = getSpreadsheet_();
  const settings = getSettings_();
  const defaultClass = settings.ClassRoom || APP.DEFAULT_CLASS;
  const admins = getEmailList_('ADMIN_EMAILS');
  const advisors = getEmailList_('ADVISOR_EMAILS');
  const teacher = findTeacherByEmailOrId_(ss, email);

  if (admins.includes(email)) {
    const tFlags = teacher ? resolveTeacherRoleFlags_(teacher.role) : { canVerifySubmissions: false };
    return {
      authenticated: true,
      userId: email,
      email: email,
      role: 'ADMIN',
      displayName: teacher ? (teacher.Name || email) : email,
      classRoom: defaultClass,
      teacherId: teacher && teacher.status === 'ACTIVE' ? teacher.teacherId : '',
      canVerifySubmissions: Boolean(teacher && teacher.status === 'ACTIVE' && tFlags.canVerifySubmissions)
    };
  }

  if (advisors.includes(email)) {
    const tFlags = teacher ? resolveTeacherRoleFlags_(teacher.role) : { canVerifySubmissions: false };
    return {
      authenticated: true,
      userId: email,
      email: email,
      role: 'ADVISOR',
      displayName: teacher ? (teacher.Name || email) : email,
      classRoom: defaultClass,
      teacherId: teacher && teacher.status === 'ACTIVE' ? teacher.teacherId : '',
      canVerifySubmissions: Boolean(teacher && teacher.status === 'ACTIVE' && tFlags.canVerifySubmissions)
    };
  }

  if (teacher && teacher.status === 'ACTIVE') {
    const tFlags = resolveTeacherRoleFlags_(teacher.role);
    return {
      authenticated: true,
      userId: teacher.teacherId,
      email: email,
      role: tFlags.systemRole,
      displayName: teacher.Name || teacher.teacherId,
      classRoom: defaultClass,
      teacherId: teacher.teacherId,
      canVerifySubmissions: tFlags.canVerifySubmissions
    };
  }

  return { authenticated: false, userId: email, email: email, role: 'VIEWER', displayName: email };
}

function requireAuth_(sessionToken, allowedRoles) {
  const user = resolveUserContext_(sessionToken);
  if (!user.authenticated) {
    throw new Error('กรุณาเข้าสู่ระบบก่อนใช้งาน');
  }
  if (allowedRoles && allowedRoles.length && !allowedRoles.includes(user.role)) {
    throw new Error('ไม่มีสิทธิ์ใช้งานส่วนนี้ (ต้องมีสิทธิ์: ' + allowedRoles.join(', ') + ')');
  }
  return user;
}

function requireAdvisor_(sessionToken) {
  return requireAuth_(sessionToken, ['ADVISOR', 'ADMIN']);
}

function requireAdmin_(sessionToken) {
  return requireAuth_(sessionToken, ['ADMIN']);
}

// ============================================================================
// 3. PHASE 2: ADVISOR SETTINGS, STUDENTS, SCHEDULE, TEACHERS & TELEGRAM CONFIG
// ============================================================================

function getSettings(sessionToken) {
  requireAdvisor_(sessionToken);
  return getSettings_();
}



/**
 * จัดเก็บรูปภาพระบบ (ตราโรงเรียน / ภาพอาคาร) ใน Google Drive (โฟลเดอร์ "รูปภาพระบบ")
 * และเก็บ File ID / URL ใน Script Properties โดยไม่เปลี่ยนโครงสร้าง Google Sheets เดิม
 */
function getSchoolMediaConfig_(type) {
  const cleanType = String(type || '').toLowerCase() === 'building' ? 'building' : 'logo';
  return cleanType === 'building'
    ? {
        type: 'building',
        fileProp: 'SCHOOL_BUILDING_FILE_ID',
        urlProp: 'SCHOOL_BUILDING_URL',
        defaultName: 'school-building',
        maxBytes: 3.5 * 1024 * 1024,
        maxBase64Len: 4900000,
        auditTag: 'SCHOOL_BUILDING'
      }
    : {
        type: 'logo',
        fileProp: 'SCHOOL_LOGO_FILE_ID',
        urlProp: 'SCHOOL_LOGO_URL',
        defaultName: 'school-logo',
        maxBytes: 2 * 1024 * 1024,
        maxBase64Len: 2800000,
        auditTag: 'SCHOOL_LOGO'
      };
}

function getOrCreateAssetsFolder_() {
  const folderName = 'รูปภาพระบบ';
  const existing = DriveApp.getFoldersByName(folderName);
  const folder = existing.hasNext() ? existing.next() : DriveApp.createFolder(folderName);
  try {
    folder.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  } catch (e) {}
  return folder;
}

function extractDriveFileIdFromUrl_(url) {
  const s = String(url || '').trim();
  let m = s.match(/lh3\.googleusercontent\.com\/d\/([A-Za-z0-9_-]{10,})/);
  if (m) return m[1];
  m = s.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:[^#]*&)?id=)([A-Za-z0-9_-]{10,})/);
  return m ? m[1] : '';
}

function uploadSchoolMediaToDrive(type, base64Data, fileName, mimeType, sessionToken) {
  const user = requireAdvisor_(sessionToken);
  const cfg = getSchoolMediaConfig_(type);
  let raw = String(base64Data || '').trim();
  if (!raw) throw new Error('ไม่พบข้อมูลรูปภาพ');
  if (raw.indexOf(',') > -1) raw = raw.split(',')[1];
  if (raw.length > cfg.maxBase64Len) throw new Error('ไฟล์มีขนาดใหญ่เกินกำหนด');

  const safeMime = ['image/png', 'image/jpeg', 'image/webp'].includes(mimeType) ? mimeType : 'image/png';
  const bytes = Utilities.base64Decode(raw);
  if (bytes.length > cfg.maxBytes) throw new Error('ไฟล์มีขนาดใหญ่เกินกำหนด');

  return withScriptLock_(() => {
    const ext = safeMime === 'image/jpeg' ? 'jpg' : (safeMime === 'image/webp' ? 'webp' : 'png');
    const stamp = Utilities.formatDate(new Date(), APP.TIMEZONE, 'yyyyMMdd_HHmmss');
    const safeName = String(fileName || (cfg.defaultName + '_' + stamp + '.' + ext))
      .replace(/[\\/:*?"<>|]/g, '_').slice(0, 100);
    const blob = Utilities.newBlob(bytes, safeMime, safeName);
    const folder = getOrCreateAssetsFolder_();
    const file = folder.createFile(blob);
    try {
      file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    } catch (e) {}
    const driveUrl = 'https://lh3.googleusercontent.com/d/' + file.getId();
    appendAuditAs_(user.userId, 'UPLOAD_DRIVE_' + cfg.auditTag, 'Settings', file.getId(), '', safeName);
    return { ok: true, fileId: file.getId(), url: driveUrl };
  });
}

function saveSchoolMedia(type, mediaInput, fileName, sessionToken) {
  const user = requireAdvisor_(sessionToken);
  const cfg = getSchoolMediaConfig_(type);
  const raw = String(mediaInput || '').trim();
  if (!raw) throw new Error('กรุณาเลือกรูปภาพหรือระบุลิงก์รูปภาพก่อนบันทึก');

  const props = PropertiesService.getScriptProperties();

  // กรณีระบุเป็นลิงก์ URL (http/https)
  if (/^https?:\/\//i.test(raw)) {
    return withScriptLock_(() => {
      const oldId = props.getProperty(cfg.fileProp) || '';
      const linkedDriveId = extractDriveFileIdFromUrl_(raw);
      if (oldId && oldId !== linkedDriveId) {
        try { DriveApp.getFileById(oldId).setTrashed(true); } catch (e) {}
      }
      if (linkedDriveId) {
        props.setProperty(cfg.fileProp, linkedDriveId);
      } else {
        props.deleteProperty(cfg.fileProp);
      }
      props.setProperty(cfg.urlProp, raw);
      appendAuditAs_(user.userId, 'UPDATE_' + cfg.auditTag + '_URL', 'Settings', linkedDriveId || 'URL', '', raw.slice(0, 120));
      const dataUrl = getSchoolMediaData_(cfg.type);
      return { ok: true, success: true, dataUrl: dataUrl || raw, url: raw };
    });
  }

  // กรณีเป็นไฟล์ Data URL (PNG/JPG/WEBP) -> บันทึกลงโฟลเดอร์ Google Drive
  const match = raw.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) throw new Error('รองรับเฉพาะไฟล์ PNG, JPG, WEBP หรือ URL ที่ขึ้นต้นด้วย https://');
  const mimeType = match[1];
  const encoded = match[2];
  if (encoded.length > cfg.maxBase64Len) throw new Error('ไฟล์มีขนาดใหญ่เกินไป');
  const bytes = Utilities.base64Decode(encoded);
  if (bytes.length > cfg.maxBytes) throw new Error('ไฟล์มีขนาดใหญ่เกินไป');

  return withScriptLock_(() => {
    const ext = mimeType === 'image/jpeg' ? 'jpg' : (mimeType === 'image/webp' ? 'webp' : 'png');
    const safeName = String(fileName || cfg.defaultName + '.' + ext).replace(/[\\/:*?"<>|]/g, '_').slice(0, 100);
    const blob = Utilities.newBlob(bytes, mimeType, safeName || (cfg.defaultName + '.' + ext));
    const folder = getOrCreateAssetsFolder_();
    const newFile = folder.createFile(blob);
    try {
      newFile.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    } catch (e) {}
    const oldId = props.getProperty(cfg.fileProp) || '';
    props.setProperty(cfg.fileProp, newFile.getId());
    const driveUrl = 'https://lh3.googleusercontent.com/d/' + newFile.getId();
    props.setProperty(cfg.urlProp, driveUrl);
    if (oldId && oldId !== newFile.getId()) {
      try { DriveApp.getFileById(oldId).setTrashed(true); } catch (e) {}
    }
    appendAuditAs_(user.userId, 'UPDATE_' + cfg.auditTag, 'Settings', newFile.getId(), '', safeName);
    return {
      ok: true,
      success: true,
      dataUrl: 'data:' + mimeType + ';base64,' + Utilities.base64Encode(bytes),
      url: driveUrl
    };
  });
}

function deleteSchoolMedia(type, sessionToken) {
  const user = requireAdvisor_(sessionToken);
  const cfg = getSchoolMediaConfig_(type);
  return withScriptLock_(() => {
    const props = PropertiesService.getScriptProperties();
    const oldId = props.getProperty(cfg.fileProp) || '';
    if (oldId) {
      try { DriveApp.getFileById(oldId).setTrashed(true); } catch (e) {}
      props.deleteProperty(cfg.fileProp);
    }
    props.deleteProperty(cfg.urlProp);
    appendAuditAs_(user.userId, 'DELETE_' + cfg.auditTag, 'Settings', oldId || 'URL', '', '');
    return { ok: true, success: true };
  });
}

function getSchoolMediaData_(type) {
  const cfg = getSchoolMediaConfig_(type);
  const props = PropertiesService.getScriptProperties();
  const fileId = props.getProperty(cfg.fileProp);
  if (fileId) {
    try {
      const blob = DriveApp.getFileById(fileId).getBlob();
      const mime = blob.getContentType();
      if (['image/png', 'image/jpeg', 'image/webp'].includes(mime)) {
        return 'data:' + mime + ';base64,' + Utilities.base64Encode(blob.getBytes());
      }
    } catch (e) {
      safeLogError_('getSchoolMediaData_(' + cfg.type + ')', e);
    }
  }
  return props.getProperty(cfg.urlProp) || '';
}

function saveSchoolLogo(dataUrl, fileName, sessionToken) {
  return saveSchoolMedia('logo', dataUrl, fileName, sessionToken);
}

function deleteSchoolLogo(sessionToken) {
  return deleteSchoolMedia('logo', sessionToken);
}

function getSchoolLogoData_() {
  return getSchoolMediaData_('logo');
}


function saveAdvisorSettings(payload, sessionToken) {
  // รองรับทั้งรูปแบบเดิม saveAdvisorSettings(payload) และแบบใหม่ saveAdvisorSettings(payload, sessionToken)
  const user = requireAdvisor_(sessionToken);
  if (!payload || typeof payload !== 'object') {
    throw new Error('ข้อมูลการตั้งค่าไม่ถูกต้อง');
  }

  return withScriptLock_(() => {
    const allowed = new Set(APP.ADVISOR_SETTING_KEYS);
    const oldSettings = getSettings_();
    const updates = [];

    Object.keys(payload).forEach(key => {
      if (!allowed.has(key)) return;
      let value = String(payload[key] == null ? '' : payload[key]).trim();
      if ([
        'DailySummaryEnabled', 'NewHomeworkAlert', 'HomeworkConfirmedAlert',
        'SubmissionStatusAlert', 'LateHomeworkAlert', 'AllowLeaderEditBeforeConfirm'
      ].includes(key)) {
        value = (value === 'true' || value.toUpperCase() === 'TRUE') ? 'TRUE' : 'FALSE';
      }
      if (key === 'Semester' && !['1', '2'].includes(value)) {
        throw new Error('ภาคเรียนต้องเป็น 1 หรือ 2');
      }
      if (key === 'AcademicYear' && !/^\d{4}$/.test(value)) {
        throw new Error('ปีการศึกษาต้องเป็นตัวเลข 4 หลัก (เช่น 2569)');
      }
      if (key === 'DailySummaryTime' && value && !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
        throw new Error('รูปแบบเวลาสรุปประจำวันต้องเป็น HH:mm (เช่น 18:00)');
      }
      if (key === 'TelegramNotifyMode') {
        value = value.toUpperCase();
        if (value !== 'GROUP') {
          throw new Error('ระบบรองรับการแจ้งเตือนผ่านกลุ่ม Telegram (GROUP) เท่านั้น');
        }
      }
      if (key === 'GroupPrivacyMode') {
        value = value.toUpperCase();
        if (!['SUMMARY_ONLY', 'STUDENT_NO_ONLY'].includes(value)) {
          throw new Error('โหมดความเป็นส่วนตัวกลุ่มต้องเป็น SUMMARY_ONLY หรือ STUDENT_NO_ONLY');
        }
      }
      if (key === 'TelegramGroupChatID' && value && !/^-?\d+$/.test(value)) {
        throw new Error('Telegram Group Chat ID ต้องเป็นตัวเลข (เช่น -1001234567890)');
      }
      if ((key === 'SchoolName' || key === 'ClassRoom') && !value) {
        throw new Error('กรุณากรอก ' + key);
      }
      updates.push([key, value]);
    });

    const ss = getSpreadsheet_();
    const sheet = ss.getSheetByName(APP.SHEETS.SETTINGS);
    const values = sheet.getDataRange().getValues();
    const rowByKey = {};
    for (let i = 1; i < values.length; i++) {
      if (values[i][0]) rowByKey[String(values[i][0])] = i + 1;
    }

    const descriptions = {
      GradeLevel: 'ระดับชั้น',
      AdvisorNames: 'รายชื่อครูที่ปรึกษา',
      TelegramNotifyMode: 'รูปแบบแจ้งเตือน (GROUP เท่านั้น)',
      TelegramGroupChatID: 'Chat ID กลุ่ม Telegram ผู้ปกครอง',
      GroupPrivacyMode: 'ความเป็นส่วนตัวในกลุ่ม (SUMMARY_ONLY/STUDENT_NO_ONLY)',
      HomeworkConfirmedAlert: 'แจ้งเมื่อครูยืนยันรายการการบ้าน',
      AllowLeaderEditBeforeConfirm: 'อนุญาตแอดมินห้องแก้ไขก่อนครูยืนยัน',
      TplNewHomework: 'แม่แบบข้อความแจ้งการบ้านใหม่',
      TplHomeworkConfirmed: 'แม่แบบข้อความแจ้งครูยืนยันการบ้าน',
      TplSubmissionStatus: 'แม่แบบข้อความแจ้งสถานะส่งงาน',
      TplLateHomework: 'แม่แบบข้อความแจ้งงานค้าง',
      TplDailySummary: 'แม่แบบข้อความสรุปประจำวัน'
    };

    updates.forEach(([key, value]) => {
      if (rowByKey[key]) {
        if (key === 'TelegramGroupChatID') sheet.getRange(rowByKey[key], 2).setNumberFormat('@');
        sheet.getRange(rowByKey[key], 2).setValue(value);
      } else {
        const nextRow = Math.max(2, sheet.getLastRow() + 1);
        if (key === 'TelegramGroupChatID') sheet.getRange(nextRow, 2).setNumberFormat('@');
        sheet.getRange(nextRow, 1, 1, 4).setValues([[key, value, descriptions[key] || 'ตั้งค่าโดยครูที่ปรึกษา', 'ADVISOR']]);
      }
    });

    const newSettings = getSettings_();
    syncDailySummaryTrigger_(newSettings);
    appendAuditAs_(user.userId, 'SAVE_SETTINGS', 'Settings', 'advisor-settings', JSON.stringify(oldSettings), JSON.stringify(updates));
    return { ok: true, settings: newSettings };
  });
}

// --- 3.1 Students Management ---

function getStudentsForAdvisor(sessionToken) {
  const user = requireAdvisor_(sessionToken);
  const ss = getSpreadsheet_();
  const settings = getSettings_();
  const creds = getCredentialStore_();
  return getValidStudents_(ss, settings.ClassRoom || user.classRoom, true).map(s => {
    const sid = s['เลขประจำตัวนักเรียน'];
    const cred = creds['CLASS_LEADER:' + sid];
    return Object.assign({}, s, {
      isClassLeader: Boolean(cred && cred.active)
    });
  });
}

function getStudentQrCardsForAdvisor(sessionToken) {
  const user = requireAdvisor_(sessionToken);
  const ss = getSpreadsheet_();
  const settings = getSettings_();
  const classRoom = settings.ClassRoom || user.classRoom;
  const students = getValidStudents_(ss, classRoom, false)
    .filter(s => s.StudentStatus !== 'INACTIVE')
    .sort((a, b) => Number(a['เลขที่']) - Number(b['เลขที่']));
  const passMap = ensureStudentPassTokens_(students, classRoom);
  return {
    classRoom: classRoom,
    schoolName: settings.SchoolName || 'โรงเรียนแก่งคอย',
    academicYear: settings.AcademicYear || '2569',
    semester: settings.Semester || '2',
    rows: students.map(s => ({
      studentNo: s['เลขที่'],
      displayName: formatStudentName_(s),
      passToken: passMap[s['เลขประจำตัวนักเรียน']] || ''
    }))
  };
}

function saveStudent(payload, sessionToken) {
  const user = requireAdvisor_(sessionToken);
  if (!payload || typeof payload !== 'object') throw new Error('ข้อมูลนักเรียนไม่ถูกต้อง');

  const settings = getSettings_();
  const classRoom = cleanStr_(payload['ชั้นห้อง'] || settings.ClassRoom || APP.DEFAULT_CLASS);
  const studentNo = cleanStr_(payload['เลขที่']);
  const studentId = cleanStr_(payload['เลขประจำตัวนักเรียน']);
  const prefix = cleanStr_(payload['คำนำหน้าชื่อ']);
  const firstName = cleanStr_(payload['ชื่อ']);
  const lastName = cleanStr_(payload['นามสกุล']);
  const status = cleanStr_(payload['StudentStatus'] || 'ACTIVE').toUpperCase();

  if (!studentId || !firstName || !lastName) {
    throw new Error('กรุณากรอกเลขประจำตัวนักเรียน ชื่อ และนามสกุล');
  }
  if (!/^\d+$/.test(studentId)) {
    throw new Error('เลขประจำตัวนักเรียนต้องเป็นตัวเลขเท่านั้น');
  }
  if (studentNo && (!/^\d+$/.test(studentNo) || Number(studentNo) < 1)) {
    throw new Error('เลขที่ต้องเป็นตัวเลขมากกว่า 0');
  }
  if (!['ACTIVE', 'INACTIVE'].includes(status)) {
    throw new Error('สถานะนักเรียนต้องเป็น ACTIVE หรือ INACTIVE');
  }

  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const sheet = ss.getSheetByName(APP.SHEETS.STUDENTS);
    const students = getValidStudents_(ss, '', true);
    const rowIndex = Number(payload._rowIndex || 0);

    const dup = students.find(s => s['เลขประจำตัวนักเรียน'] === studentId && s._rowIndex !== rowIndex);
    if (dup) {
      throw new Error('เลขประจำตัวนักเรียน ' + studentId + ' มีอยู่ในระบบแล้ว');
    }

    const rowValues = [classRoom, studentNo, studentId, prefix, firstName, lastName, status];

    if (rowIndex >= 2) {
      const existing = students.find(s => s._rowIndex === rowIndex);
      if (!existing) throw new Error('ไม่พบข้อมูลนักเรียนที่ต้องการแก้ไข');
      sheet.getRange(rowIndex, 3).setNumberFormat('@');
      sheet.getRange(rowIndex, 1, 1, 7).setValues([rowValues]);
      sheet.getRange(rowIndex, 3).setNumberFormat('@').setValue(studentId);
      appendAuditAs_(user.userId, 'UPDATE_STUDENT', 'Students', studentId, JSON.stringify(existing), JSON.stringify(rowValues));
    } else {
      const nextRow = Math.max(2, sheet.getLastRow() + 1);
      sheet.getRange(nextRow, 3).setNumberFormat('@');
      sheet.getRange(nextRow, 1, 1, 7).setValues([rowValues]);
      sheet.getRange(nextRow, 3).setNumberFormat('@').setValue(studentId);
      appendAuditAs_(user.userId, 'ADD_STUDENT', 'Students', studentId, '', JSON.stringify(rowValues));
    }

    return { ok: true, students: getValidStudents_(ss, settings.ClassRoom || user.classRoom, true) };
  });
}

function toggleStudentStatus(studentId, newStatus, sessionToken) {
  const user = requireAdvisor_(sessionToken);
  const id = cleanStr_(studentId);
  const status = cleanStr_(newStatus).toUpperCase();
  if (!id || !['ACTIVE', 'INACTIVE'].includes(status)) {
    throw new Error('ข้อมูลสถานะนักเรียนไม่ถูกต้อง');
  }

  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const sheet = ss.getSheetByName(APP.SHEETS.STUDENTS);
    const students = getValidStudents_(ss, '', true);
    const target = students.find(s => s['เลขประจำตัวนักเรียน'] === id);
    if (!target) throw new Error('ไม่พบนักเรียนรหัส ' + id);

    const oldStatus = target.StudentStatus || 'ACTIVE';
    sheet.getRange(target._rowIndex, 7).setValue(status);
    appendAuditAs_(user.userId, 'TOGGLE_STUDENT_STATUS', 'Students', id, oldStatus, status);
    return { ok: true };
  });
}

function importStudentsBatch(rows, sessionToken) {
  const user = requireAdvisor_(sessionToken);
  if (!Array.isArray(rows) || !rows.length) {
    throw new Error('ไม่มีข้อมูลนักเรียนสำหรับนำเข้า');
  }
  const settings = getSettings_();
  const defaultClass = settings.ClassRoom || APP.DEFAULT_CLASS;

  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const sheet = ss.getSheetByName(APP.SHEETS.STUDENTS);
    const existing = getValidStudents_(ss, '', true);
    const seenIds = new Set(existing.map(s => s['เลขประจำตัวนักเรียน']));
    const batchIds = new Set();

    const toAppend = [];
    const skipped = [];

    rows.forEach((r, idx) => {
      const sid = cleanStr_(r.studentId || r['เลขประจำตัวนักเรียน']);
      const fname = cleanStr_(r.firstName || r['ชื่อ']);
      const lname = cleanStr_(r.lastName || r['นามสกุล']);
      const no = cleanStr_(r.no || r['เลขที่']);
      const prefix = cleanStr_(r.prefix || r['คำนำหน้าชื่อ']);
      const cls = cleanStr_(r.classRoom || r['ชั้นห้อง'] || defaultClass);

      if (!sid || !fname || !lname) {
        skipped.push({ row: idx + 1, studentId: sid, reason: 'ข้อมูลไม่ครบ (รหัส/ชื่อ/นามสกุล)' });
        return;
      }
      if (!/^\d+$/.test(sid)) {
        skipped.push({ row: idx + 1, studentId: sid, reason: 'รหัสนักเรียนต้องเป็นตัวเลข' });
        return;
      }
      if (seenIds.has(sid) || batchIds.has(sid)) {
        skipped.push({ row: idx + 1, studentId: sid, reason: 'รหัสนักเรียนซ้ำในระบบหรือไฟล์นำเข้า' });
        return;
      }
      batchIds.add(sid);
      toAppend.push([cls, no, sid, prefix, fname, lname, 'ACTIVE']);
    });

    if (toAppend.length) {
      const startRow = Math.max(2, sheet.getLastRow() + 1);
      sheet.getRange(startRow, 3, toAppend.length, 1).setNumberFormat('@');
      sheet.getRange(startRow, 1, toAppend.length, 7).setValues(toAppend);
      for (let i = 0; i < toAppend.length; i++) {
        sheet.getRange(startRow + i, 3).setNumberFormat('@').setValue(toAppend[i][2]);
      }
      appendAuditAs_(user.userId, 'IMPORT_STUDENTS', 'Students', 'batch', '', 'imported=' + toAppend.length + ', skipped=' + skipped.length);
    }

    return { ok: true, importedCount: toAppend.length, skipped: skipped };
  });
}

// --- 3.2 ClassSchedule Management ---

function getScheduleForAdvisor(sessionToken) {
  const user = requireAdvisor_(sessionToken);
  const ss = getSpreadsheet_();
  const settings = getSettings_();
  return getValidSchedule_(
    ss,
    String(settings.AcademicYear || APP.DEFAULT_YEAR),
    String(settings.Semester || APP.DEFAULT_SEMESTER),
    settings.ClassRoom || user.classRoom || APP.DEFAULT_CLASS
  );
}

function saveScheduleRow(payload, sessionToken) {
  const user = requireAdvisor_(sessionToken);
  if (!payload || typeof payload !== 'object') throw new Error('ข้อมูลตารางเรียนไม่ถูกต้อง');

  const required = ['DayOfWeek', 'PeriodNo', 'StartTime', 'EndTime'];
  required.forEach(k => {
    if (payload[k] === undefined || String(payload[k]).trim() === '') {
      throw new Error('กรุณากรอกข้อมูล ' + k);
    }
  });

  const validDays = ['จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์', 'อาทิตย์'];
  const day = cleanStr_(payload.DayOfWeek);
  const periodNo = String(payload.PeriodNo).trim();
  const startTime = cleanStr_(payload.StartTime);
  const endTime = cleanStr_(payload.EndTime);
  const activityType = cleanStr_(payload.ActivityType || 'SUBJECT').toUpperCase();
  const subjectCode = cleanStr_(payload.SubjectCode);
  const subjectName = cleanStr_(payload.SubjectName);
  const teacherName = cleanStr_(payload.TeacherName);
  const verified = cleanStr_(payload.Verified || 'รอตรวจสอบ');

  if (!validDays.includes(day)) throw new Error('วันในสัปดาห์ไม่ถูกต้อง');
  if (!/^\d+$/.test(periodNo)) throw new Error('คาบเรียนต้องเป็นตัวเลข');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(endTime)) {
    throw new Error('รูปแบบเวลาต้องเป็น HH:mm');
  }
  if (startTime >= endTime) {
    throw new Error('เวลาเริ่มต้องน้อยกว่าเวลาสิ้นสุด');
  }
  if (activityType === 'SUBJECT' && !subjectName && !subjectCode) {
    throw new Error('กรุณากรอกรหัสวิชาหรือชื่อวิชาสำหรับคาบเรียน');
  }

  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const settings = getSettings_();
    const year = cleanStr_(payload.AcademicYear || settings.AcademicYear || APP.DEFAULT_YEAR);
    const sem = cleanStr_(payload.Semester || settings.Semester || APP.DEFAULT_SEMESTER);
    const cls = cleanStr_(payload.ClassRoom || settings.ClassRoom || APP.DEFAULT_CLASS);
    const sheet = ss.getSheetByName(APP.SHEETS.SCHEDULE);
    const existingList = getValidSchedule_(ss, year, sem, cls);
    const rowIndex = Number(payload._rowIndex || 0);

    const dup = existingList.find(r =>
      String(r.DayOfWeek) === day &&
      String(r.PeriodNo) === periodNo &&
      r._rowIndex !== rowIndex
    );
    if (dup) {
      throw new Error('มีรายการตารางเรียนของวัน' + day + ' คาบที่ ' + periodNo + ' อยู่แล้ว กรุณาแก้ไขรายการเดิม');
    }

    ensureClassScheduleTeacherIdCol_(sheet);
    const teachers = getValidTeachers_(ss);
    const resolvedTid = cleanStr_(payload.TeacherID) || resolveTeacherIdFromName_(teachers, teacherName);

    const rowValues = [
      year, sem, cls, day, Number(periodNo), startTime, endTime,
      subjectCode, subjectName, teacherName, activityType, verified, resolvedTid
    ];

    if (rowIndex >= 2) {
      const target = existingList.find(r => r._rowIndex === rowIndex);
      if (!target) throw new Error('ไม่พบแถวตารางเรียนที่ต้องการแก้ไข');
      sheet.getRange(rowIndex, 1, 1, 13).setValues([rowValues]);
      appendAuditAs_(user.userId, 'UPDATE_SCHEDULE', 'ClassSchedule', day + '-P' + periodNo, JSON.stringify(target), JSON.stringify(rowValues));
    } else {
      sheet.appendRow(rowValues);
      appendAuditAs_(user.userId, 'ADD_SCHEDULE', 'ClassSchedule', day + '-P' + periodNo, '', JSON.stringify(rowValues));
    }

    return { ok: true, schedule: getValidSchedule_(ss, year, sem, cls) };
  });
}

function verifyScheduleRow(rowIndex, verifiedStatus, sessionToken) {
  const user = requireAdvisor_(sessionToken);
  const idx = Number(rowIndex);
  const status = cleanStr_(verifiedStatus);
  if (!idx || idx < 2 || !['ตรวจสอบแล้ว', 'รอตรวจสอบ'].includes(status)) {
    throw new Error('ข้อมูลการยืนยันตารางเรียนไม่ถูกต้อง');
  }
  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const sheet = ss.getSheetByName(APP.SHEETS.SCHEDULE);
    const oldVal = sheet.getRange(idx, 12).getDisplayValue();
    sheet.getRange(idx, 12).setValue(status);
    appendAuditAs_(user.userId, 'VERIFY_SCHEDULE', 'ClassSchedule', 'row:' + idx, oldVal, status);
    return { ok: true };
  });
}

function importScheduleBatch(rows, sessionToken) {
  const user = requireAdvisor_(sessionToken);
  if (!Array.isArray(rows) || !rows.length) {
    throw new Error('ไม่มีข้อมูลตารางเรียนสำหรับนำเข้า');
  }
  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const settings = getSettings_();
    const year = String(settings.AcademicYear || APP.DEFAULT_YEAR);
    const sem = String(settings.Semester || APP.DEFAULT_SEMESTER);
    const cls = String(settings.ClassRoom || APP.DEFAULT_CLASS);
    const sheet = ss.getSheetByName(APP.SHEETS.SCHEDULE);
    ensureClassScheduleTeacherIdCol_(sheet);
    const existing = getValidSchedule_(ss, year, sem, cls);
    const teachers = getValidTeachers_(ss);

    let updated = 0;
    let added = 0;
    const skipped = [];

    rows.forEach((r, idx) => {
      const day = cleanStr_(r.DayOfWeek);
      const period = String(r.PeriodNo == null ? '' : r.PeriodNo).trim();
      const start = cleanStr_(r.StartTime);
      const end = cleanStr_(r.EndTime);
      if (!day || period === '' || !start || !end) {
        skipped.push({ row: idx + 1, reason: 'ขาด วัน/คาบ/เวลาเริ่ม/เวลาสิ้นสุด' });
        return;
      }
      const teacherName = cleanStr_(r.TeacherName);
      const resolvedTid = cleanStr_(r.TeacherID) || resolveTeacherIdFromName_(teachers, teacherName);
      const match = existing.find(e => e.DayOfWeek === day && String(e.PeriodNo) === period);
      const rowValues = [
        year, sem, cls, day, Number(period), start, end,
        cleanStr_(r.SubjectCode), cleanStr_(r.SubjectName), teacherName,
        cleanStr_(r.ActivityType || 'SUBJECT'), cleanStr_(r.Verified || 'รอตรวจสอบ'), resolvedTid
      ];
      if (match) {
        sheet.getRange(match._rowIndex, 1, 1, 13).setValues([rowValues]);
        updated++;
      } else {
        sheet.appendRow(rowValues);
        added++;
      }
    });

    appendAuditAs_(user.userId, 'IMPORT_SCHEDULE', 'ClassSchedule', 'batch', '', 'added=' + added + ', updated=' + updated);
    return { ok: true, added: added, updated: updated, skipped: skipped };
  });
}

// --- 3.3 Teachers, Subjects & Class Leaders Management ---

function getTeachersForAdvisor(sessionToken) {
  requireAdvisor_(sessionToken);
  const ss = getSpreadsheet_();
  const settings = getSettings_();
  const year = String(settings.AcademicYear || APP.DEFAULT_YEAR);
  const sem = String(settings.Semester || APP.DEFAULT_SEMESTER);
  const cls = settings.ClassRoom || APP.DEFAULT_CLASS;

  const teachers = getValidTeachers_(ss);
  const subjects = getValidSubjects_(ss, year, sem, cls);
  const schedule = getValidSchedule_(ss, year, sem, cls);
  const scheduleSubjects = extractScheduleSubjects_(schedule);
  const creds = getCredentialStore_();
  const students = getValidStudents_(ss, cls, true);

  const leaders = Object.keys(creds)
    .map(k => creds[k])
    .filter(c => c && c.role === 'CLASS_LEADER')
    .map(c => ({
      studentId: c.refId,
      displayName: c.displayName,
      classRoom: c.classRoom,
      active: Boolean(c.active)
    }));

  return {
    teachers: teachers.map(t => ({
      _rowIndex: t._rowIndex,
      teacherId: t.teacherId,
      Name: t.Name,
      role: t.role,
      status: t.status,
      group: t.group,
      hasPassword: Boolean(t.password || (creds['TEACHER:' + t.teacherId] && creds['TEACHER:' + t.teacherId].active)),
      suggestedSubjects: scheduleSubjects.filter(s => teacherMatchesScheduleName_(t.Name, s.TeacherName))
    })),
    subjects: subjects,
    scheduleSubjects: scheduleSubjects,
    leaders: leaders,
    activeStudents: students.filter(s => s.StudentStatus !== 'INACTIVE')
  };
}

function syncSubjectsFromSchedule(sessionToken) {
  const user = requireAdvisor_(sessionToken);
  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const settings = getSettings_();
    const year = String(settings.AcademicYear || APP.DEFAULT_YEAR);
    const sem = String(settings.Semester || APP.DEFAULT_SEMESTER);
    const cls = settings.ClassRoom || APP.DEFAULT_CLASS;

    const teachers = getValidTeachers_(ss).filter(t => t.status === 'ACTIVE');
    const schSheet = ss.getSheetByName(APP.SHEETS.SCHEDULE);
    ensureClassScheduleTeacherIdCol_(schSheet);
    const scheduleRows = getValidSchedule_(ss, year, sem, cls);

    let updatedCount = 0;
    const unmatched = [];

    scheduleRows.forEach(r => {
      const act = cleanStr_(r.ActivityType).toUpperCase();
      if (act === 'BREAK' || r.ActivityType === 'พัก') return;
      if (!r.SubjectCode && (!r.SubjectName || act === 'ACTIVITY')) return;
      const matchedTeachers = teachers.filter(t => teacherMatchesScheduleName_(t.Name, r.TeacherName));
      if (!matchedTeachers.length) {
        if (r.TeacherName) unmatched.push((r.SubjectCode || r.SubjectName) + ' (' + r.TeacherName + ')');
        return;
      }
      const joinedIds = matchedTeachers.map(t => t.teacherId).join(',');
      if (r.TeacherID !== joinedIds) {
        schSheet.getRange(r._rowIndex, 13).setNumberFormat('@').setValue(joinedIds);
        updatedCount++;
      }
    });

    if (updatedCount > 0) {
      appendAuditAs_(user.userId, 'SYNC_SCHEDULE_TEACHER_ID', 'ClassSchedule', 'batch', '', 'updated=' + updatedCount);
    }
    return { ok: true, addedCount: updatedCount, unmatched: unmatched };
  });
}

function saveTeacher(payload, sessionToken) {
  const user = requireAdvisor_(sessionToken);
  if (!payload || typeof payload !== 'object') throw new Error('ข้อมูลครูไม่ถูกต้อง');

  const teacherId = cleanStr_(payload.teacherId || payload.TeacherID) || ('T-' + Utilities.getUuid().slice(0, 6).toUpperCase());
  const rawPass = String(payload.password == null ? (payload.pin == null ? '' : payload.pin) : payload.password).trim();
  const name = cleanStr_(payload.Name || payload['ชื่อที่แสดง'] || [payload['คำนำหน้า'], payload['ชื่อ'], payload['นามสกุล']].filter(Boolean).join(' '));
  const role = cleanStr_(payload.role || payload.Role || 'ครูผู้สอน');
  const status = cleanStr_(payload.status || payload.Status || 'ACTIVE').toUpperCase();
  const group = cleanStr_(payload.group);

  if (!name) {
    throw new Error('กรุณากรอกชื่อครู (Name)');
  }
  const allowedRoles = ['ครูประจำชั้น', 'ครูผู้สอน', 'ครูประจำชั้นและผู้สอน', 'ADVISOR', 'SUBJECT_TEACHER', 'ADVISOR_TEACHER', 'TEACHER', 'ADMIN'];
  if (!allowedRoles.includes(role) && !allowedRoles.includes(role.toUpperCase())) {
    throw new Error('สถานะ/บทบาทครูไม่ถูกต้อง (ต้องเป็น ครูประจำชั้น หรือ ครูผู้สอน)');
  }
  if (!['ACTIVE', 'INACTIVE'].includes(status)) {
    throw new Error('สถานะครูต้องเป็น ACTIVE หรือ INACTIVE');
  }
  if (rawPass && rawPass.length < 4) {
    throw new Error('รหัสผ่านต้องมีอย่างน้อย 4 ตัวอักษร');
  }

  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const sheet = ss.getSheetByName(APP.SHEETS.TEACHERS);
    const teachers = getValidTeachers_(ss);
    const rowIndex = Number(payload._rowIndex || 0);
    const dup = teachers.find(t => t.teacherId.toLowerCase() === teacherId.toLowerCase() && t._rowIndex !== rowIndex);
    if (dup) throw new Error('รหัสครู ' + teacherId + ' ซ้ำในระบบ');

    // ปรับหัวคอลัมน์เป็นชุดใหม่หากยังเป็นหัวคอลัมน์แม่แบบเดิมและยังไม่มีข้อมูลจริง
    if (teachers.length === 0 && sheet.getLastColumn() !== 6) {
      sheet.clearContents();
      sheet.getRange(1, 1, 1, 6).setValues([['teacherId', 'password', 'Name', 'role', 'status', 'group']]);
    }

    const existing = rowIndex >= 2 ? teachers.find(t => t._rowIndex === rowIndex) : null;
    if (rowIndex >= 2 && !existing) throw new Error('ไม่พบข้อมูลครูที่ต้องการแก้ไข');

    const storedPassword = rawPass
      ? hashPasswordForSheet_(rawPass)
      : (existing ? existing.password : '');

    const rowValues = [teacherId, storedPassword, name, role, status, group];
    const auditSafe = [teacherId, storedPassword ? '***' : '', name, role, status, group];

    if (rowIndex >= 2) {
      sheet.getRange(rowIndex, 1, 1, 2).setNumberFormat('@');
      sheet.getRange(rowIndex, 1, 1, 6).setValues([rowValues]);
      appendAuditAs_(user.userId, 'UPDATE_TEACHER', 'Teachers', teacherId, existing ? existing.Name : '', JSON.stringify(auditSafe));
    } else {
      const nextRow = Math.max(2, sheet.getLastRow() + 1);
      sheet.getRange(nextRow, 1, 1, 2).setNumberFormat('@');
      sheet.getRange(nextRow, 1, 1, 6).setValues([rowValues]);
      appendAuditAs_(user.userId, 'ADD_TEACHER', 'Teachers', teacherId, '', JSON.stringify(auditSafe));
    }

    if (rawPass) {
      const flags = resolveTeacherRoleFlags_(role);
      setAccountPinInternal_(flags.systemRole, teacherId, teacherId, name, user.classRoom, rawPass, status === 'ACTIVE');
    }

    return { ok: true, teacherId: teacherId };
  });
}

function saveTeacherAndSubject(payload, sessionToken) {
  const tRes = saveTeacher(payload, sessionToken);
  const subCode = cleanStr_(payload && payload.SubjectCode);
  const subName = cleanStr_(payload && payload.SubjectName);
  if (subCode || subName) {
    saveSubject({
      _rowIndex: payload.subRowIndex || '',
      SubjectCode: subCode || subName,
      SubjectName: subName || subCode,
      TeacherID: tRes.teacherId,
      Status: payload.subStatus || 'ACTIVE'
    }, sessionToken);
  }
  return { ok: true, teacherId: tRes.teacherId };
}

function saveSubject(payload, sessionToken) {
  const user = requireAdvisor_(sessionToken);
  if (!payload || typeof payload !== 'object') throw new Error('ข้อมูลรายวิชาไม่ถูกต้อง');

  const settings = getSettings_();
  const subjectCode = cleanStr_(payload.SubjectCode);
  const subjectName = cleanStr_(payload.SubjectName || subjectCode);
  const teacherId = cleanStr_(payload.TeacherID);
  const classRoom = cleanStr_(payload.ClassRoom || settings.ClassRoom || APP.DEFAULT_CLASS);
  const year = cleanStr_(payload.AcademicYear || settings.AcademicYear || APP.DEFAULT_YEAR);
  const sem = cleanStr_(payload.Semester || settings.Semester || APP.DEFAULT_SEMESTER);

  if ((!subjectCode && !subjectName) || !teacherId) {
    throw new Error('กรุณากรอกรหัสวิชา/ชื่อวิชา และเลือกครูผู้สอน');
  }

  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const teachers = getValidTeachers_(ss);
    const teacher = teachers.find(t => t.teacherId === teacherId);
    if (!teacher) {
      throw new Error('ไม่พบรหัสครูผู้สอน ' + teacherId);
    }

    const schSheet = ss.getSheetByName(APP.SHEETS.SCHEDULE);
    ensureClassScheduleTeacherIdCol_(schSheet);
    const rows = getValidSchedule_(ss, year, sem, classRoom);
    let updated = 0;

    rows.forEach(r => {
      const codeMatch = subjectCode && r.SubjectCode === subjectCode;
      const nameMatch = subjectName && r.SubjectName === subjectName;
      const idxMatch = Number(payload._rowIndex || 0) === r._rowIndex;
      if (idxMatch || codeMatch || nameMatch) {
        const curIds = parseIdList_(r.TeacherID || resolveTeacherIdFromName_(teachers, r.TeacherName));
        if (!curIds.includes(teacher.teacherId)) curIds.push(teacher.teacherId);
        const curNames = curIds
          .map(id => { const tObj = teachers.find(x => x.teacherId === id); return tObj ? tObj.Name : ''; })
          .filter(Boolean);
        const finalNames = curNames.length ? curNames.join(', ') : teacher.Name;
        const finalIds = curIds.join(',');
        schSheet.getRange(r._rowIndex, 8, 1, 3).setValues([[subjectCode || r.SubjectCode, subjectName || r.SubjectName, finalNames]]);
        schSheet.getRange(r._rowIndex, 13).setNumberFormat('@').setValue(finalIds);
        updated++;
      }
    });

    // กรณีวิชายังไม่มีใน ClassSchedule และมีชีต Subjects เดิมอยู่ ให้บันทึกเสริมใน Subjects ได้ด้วย
    if (updated === 0) {
      let subSheet = ss.getSheetByName(APP.SHEETS.SUBJECTS);
      if (subSheet) {
        const subId = cleanStr_(payload.SubjectID) || ('SUB-' + generateRandomToken_(6));
        subSheet.appendRow([subId, subjectCode, subjectName, teacherId, classRoom, year, sem, cleanStr_(payload.Status || 'ACTIVE').toUpperCase()]);
      }
    }

    appendAuditAs_(user.userId, 'LINK_SUBJECT_SCHEDULE', 'ClassSchedule', subjectCode || subjectName, '', 'teacherId=' + teacherId + ', rowsUpdated=' + updated);
    return { ok: true, updatedRows: updated };
  });
}

function unassignTeacherSubject(teacherId, subjectCode, sessionToken) {
  const user = requireAdvisor_(sessionToken);
  const tid = cleanStr_(teacherId);
  const code = cleanStr_(subjectCode);
  if (!tid || !code) throw new Error('ข้อมูลไม่ครบถ้วน');

  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const settings = getSettings_();
    const year = String(settings.AcademicYear || APP.DEFAULT_YEAR);
    const sem = String(settings.Semester || APP.DEFAULT_SEMESTER);
    const cls = settings.ClassRoom || APP.DEFAULT_CLASS;
    const teachers = getValidTeachers_(ss);
    const schSheet = ss.getSheetByName(APP.SHEETS.SCHEDULE);
    ensureClassScheduleTeacherIdCol_(schSheet);
    const rows = getValidSchedule_(ss, year, sem, cls);

    let updated = 0;
    rows.forEach(r => {
      if (r.SubjectCode !== code && r.SubjectName !== code) return;
      const curIds = parseIdList_(r.TeacherID || resolveTeacherIdFromName_(teachers, r.TeacherName));
      if (!curIds.includes(tid)) return;
      const nextIds = curIds.filter(id => id !== tid);
      const nextNames = nextIds
        .map(id => { const tObj = teachers.find(x => x.teacherId === id); return tObj ? tObj.Name : ''; })
        .filter(Boolean)
        .join(', ');
      schSheet.getRange(r._rowIndex, 10).setValue(nextNames);
      schSheet.getRange(r._rowIndex, 13).setNumberFormat('@').setValue(nextIds.join(','));
      updated++;
    });

    appendAuditAs_(user.userId, 'UNASSIGN_SUBJECT_TEACHER', 'ClassSchedule', code, tid, 'rowsUpdated=' + updated);
    return { ok: true, updatedRows: updated };
  });
}

function setAccountPin(payload, sessionToken) {
  const user = requireAdvisor_(sessionToken);
  const role = cleanStr_(payload && payload.role).toUpperCase();
  const refId = cleanStr_(payload && payload.refId);
  const pin = String(payload && payload.pin == null ? '' : payload.pin).trim();
  const active = payload && payload.active !== false;

  if (!['TEACHER', 'CLASS_LEADER', 'ADVISOR'].includes(role)) {
    throw new Error('ประเภทบัญชีไม่ถูกต้อง');
  }
  if (role === 'ADVISOR' && user.role !== 'ADMIN' && refId.toLowerCase() !== user.userId.toLowerCase()) {
    throw new Error('เฉพาะ Admin หรือเจ้าของบัญชีที่ตั้งค่า PIN ครูที่ปรึกษาได้');
  }
  if (active && pin.length < 4) {
    throw new Error('รหัส PIN ต้องมีอย่างน้อย 4 ตัวอักษร');
  }

  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const settings = getSettings_();
    const classRoom = settings.ClassRoom || APP.DEFAULT_CLASS;
    let displayName = refId;
    let identifier = refId;

    if (role === 'TEACHER') {
      const t = findTeacherByEmailOrId_(ss, refId);
      if (!t) throw new Error('ไม่พบครูผู้สอนรหัส ' + refId);
      identifier = t.teacherId;
      displayName = t.Name || t.teacherId;
    } else if (role === 'CLASS_LEADER') {
      const s = findStudentById_(ss, refId);
      if (!s || s.StudentStatus === 'INACTIVE') throw new Error('ไม่พบนักเรียนที่ใช้งานอยู่รหัส ' + refId);
      identifier = s['เลขประจำตัวนักเรียน'];
      displayName = formatStudentName_(s);
    }

    setAccountPinInternal_(role, refId, identifier, displayName, classRoom, pin, active);
    appendAuditAs_(user.userId, 'SET_ACCOUNT_PIN', 'Auth', role + ':' + refId, '', 'active=' + active);
    return { ok: true };
  });
}

function getMyTeacherProfile(sessionToken) {
  const user = requireAuth_(sessionToken, ['TEACHER', 'ADVISOR', 'ADMIN']);
  const ss = getSpreadsheet_();
  const settings = getSettings_();
  const year = String(settings.AcademicYear || APP.DEFAULT_YEAR);
  const sem = String(settings.Semester || APP.DEFAULT_SEMESTER);
  const cls = user.classRoom || settings.ClassRoom || APP.DEFAULT_CLASS;

  const lookupKey = user.teacherId || user.email || user.userId;
  const teacher = findTeacherByEmailOrId_(ss, lookupKey);
  if (!teacher) {
    return {
      found: false,
      teacherId: '',
      Name: user.displayName || user.userId,
      role: user.role,
      group: '',
      status: 'ACTIVE',
      subjects: []
    };
  }

  const subjects = getValidSubjects_(ss, year, sem, cls)
    .filter(s => teacherIdInList_(s.TeacherID, teacher.teacherId))
    .map(s => ({ SubjectCode: s.SubjectCode, SubjectName: s.SubjectName }));

  return {
    found: true,
    teacherId: teacher.teacherId,
    Name: teacher.Name || '',
    role: teacher.role || user.role,
    group: teacher.group || '',
    status: teacher.status || 'ACTIVE',
    subjects: subjects
  };
}

function saveMyTeacherProfile(payload, sessionToken) {
  const user = requireAuth_(sessionToken, ['TEACHER', 'ADVISOR', 'ADMIN']);
  if (!payload || typeof payload !== 'object') throw new Error('ข้อมูลไม่ถูกต้อง');
  const newName = cleanStr_(payload.Name);
  if (!newName) throw new Error('กรุณากรอกชื่อ-นามสกุลที่แสดงในระบบ');

  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const lookupKey = user.teacherId || user.email || user.userId;
    const teacher = findTeacherByEmailOrId_(ss, lookupKey);
    if (!teacher) {
      throw new Error('ไม่พบข้อมูลบัญชีครูในชีต Teachers (บัญชีผู้ดูแลระบบจากอีเมลสามารถเปลี่ยนรหัสผ่านได้อย่างเดียว)');
    }

    const oldName = teacher.Name || '';
    const sheet = ss.getSheetByName(APP.SHEETS.TEACHERS);
    sheet.getRange(teacher._rowIndex, 3).setValue(newName);

    // อัปเดตชื่อใน Credential Store หากมี
    const creds = getCredentialStore_();
    let credUpdated = false;
    Object.keys(creds).forEach(key => {
      const rec = creds[key];
      if (rec && (rec.refId === teacher.teacherId || rec.identifier === teacher.teacherId)) {
        rec.displayName = newName;
        credUpdated = true;
      }
    });
    if (credUpdated) {
      PropertiesService.getScriptProperties().setProperty('AUTH_CREDENTIALS_JSON', JSON.stringify(creds));
    }

    // อัปเดตชื่อใน Session ปัจจุบัน
    if (sessionToken) {
      const sess = getServerSession_(sessionToken);
      if (sess) {
        sess.displayName = newName;
        CacheService.getScriptCache().put('SESSION_' + sessionToken, JSON.stringify(sess), APP.SESSION_TTL_SEC);
      }
    }

    appendAuditAs_(user.userId, 'UPDATE_OWN_TEACHER_PROFILE', 'Teachers', teacher.teacherId, oldName, newName);
    return { ok: true, Name: newName };
  });
}

function changeMyPassword(payload, sessionToken) {
  const user = requireAuth_(sessionToken, ['TEACHER', 'ADVISOR', 'ADMIN']);
  const newPass = String(payload && payload.newPassword == null ? '' : payload.newPassword).trim();
  const confirmPass = String(payload && payload.confirmPassword == null ? '' : payload.confirmPassword).trim();

  if (newPass.length < 4) {
    throw new Error('รหัสผ่านใหม่ต้องมีอย่างน้อย 4 ตัวอักษร');
  }
  if (newPass !== confirmPass) {
    throw new Error('รหัสผ่านใหม่และยืนยันรหัสผ่านไม่ตรงกัน');
  }

  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const settings = getSettings_();
    const cls = user.classRoom || settings.ClassRoom || APP.DEFAULT_CLASS;
    const lookupKey = user.teacherId || user.email || user.userId;
    const teacher = findTeacherByEmailOrId_(ss, lookupKey);

    if (teacher) {
      const sheet = ss.getSheetByName(APP.SHEETS.TEACHERS);
      sheet.getRange(teacher._rowIndex, 2).setNumberFormat('@').setValue(hashPasswordForSheet_(newPass));

      const flags = resolveTeacherRoleFlags_(teacher.role);
      setAccountPinInternal_(flags.systemRole, teacher.teacherId, teacher.teacherId, teacher.Name || teacher.teacherId, cls, newPass, teacher.status === 'ACTIVE');

      // หากบัญชีมี entry แยกเป็น TEACHER/ADVISOR/ADMIN ใน Credential Store ให้อัปเดตให้ตรงกัน
      const creds = getCredentialStore_();
      ['TEACHER', 'ADVISOR', 'ADMIN'].forEach(r => {
        const k = r + ':' + teacher.teacherId;
        if (creds[k]) {
          setAccountPinInternal_(r, teacher.teacherId, creds[k].identifier || teacher.teacherId, teacher.Name || creds[k].displayName, cls, newPass, teacher.status === 'ACTIVE');
        }
      });

      appendAuditAs_(user.userId, 'CHANGE_OWN_PASSWORD', 'Teachers', teacher.teacherId, '', 'password updated');
    } else {
      setAccountPinInternal_(user.role, user.userId, user.email || user.userId, user.displayName || user.userId, cls, newPass, true);
      appendAuditAs_(user.userId, 'CHANGE_OWN_PASSWORD', 'Auth', user.role + ':' + user.userId, '', 'password updated');
    }

    return { ok: true };
  });
}

// --- 3.4 Telegram Configuration (Advisor / Admin) ---

function getTelegramStatus(sessionToken) {
  requireAdvisor_(sessionToken);
  const token = getTelegramToken_();
  if (!token) {
    return { configured: false, botUsername: '', botName: '', webhookUrl: '', webAppUrl: safeWebAppUrl_() };
  }
  const me = callTelegramApi_('getMe', {});
  const wh = callTelegramApi_('getWebhookInfo', {});
  return {
    configured: true,
    botUsername: me.ok && me.result ? me.result.username : '',
    botName: me.ok && me.result ? me.result.first_name : '',
    webhookUrl: wh.ok && wh.result ? (wh.result.url || '') : '',
    webAppUrl: safeWebAppUrl_()
  };
}

function saveTelegramToken(token, sessionToken) {
  const user = requireAdvisor_(sessionToken);
  const cleanToken = String(token || '').trim();
  if (!cleanToken || !cleanToken.includes(':')) {
    throw new Error('รูปแบบ Telegram Bot Token ไม่ถูกต้อง');
  }
  PropertiesService.getScriptProperties().setProperty('TELEGRAM_BOT_TOKEN', cleanToken);
  const me = callTelegramApi_('getMe', {});
  if (!me.ok) {
    throw new Error('บันทึก Token แล้ว แต่เชื่อมต่อ Telegram API ไม่สำเร็จ: ' + (me.description || 'Unknown error'));
  }
  appendAuditAs_(user.userId, 'UPDATE_TELEGRAM_TOKEN', 'ScriptProperties', 'TELEGRAM_BOT_TOKEN', '***', 'bot=@' + me.result.username);
  return { ok: true, botUsername: me.result.username, botName: me.result.first_name };
}

function configureTelegramWebhook(sessionToken) {
  const user = requireAdvisor_(sessionToken);
  const url = safeWebAppUrl_();
  if (!url) {
    throw new Error('ยังไม่พบ Web App URL กรุณา Deploy เป็น Web App ก่อน');
  }
  const res = callTelegramApi_('setWebhook', { url: url });
  if (!res.ok) {
    throw new Error('ตั้งค่า Webhook ไม่สำเร็จ: ' + (res.description || 'Unknown error'));
  }
  appendAuditAs_(user.userId, 'SET_TELEGRAM_WEBHOOK', 'Telegram', 'webhook', '', url);
  return { ok: true, webhookUrl: url };
}

function sendTelegramTestMessage(payload, sessionToken) {
  const user = requireAdvisor_(sessionToken);
  const settings = getSettings_();
  const chatId = cleanStr_(payload && payload.chatId) || cleanStr_(settings.TelegramGroupChatID);
  const message = cleanStr_(payload && payload.message) ||
    '✅ ทดสอบการเชื่อมต่อ Telegram Bot\nระบบ Smart Homework Alert (' + (settings.SchoolName || APP.DEFAULT_SCHOOL) + ' · ชั้น ' + (settings.ClassRoom || APP.DEFAULT_CLASS) + ')\nส่งโดย: ' + user.displayName;
  if (!chatId) {
    throw new Error('กรุณาระบุ Telegram Chat ID หรือตั้งค่ากลุ่มผู้ปกครอง (TelegramGroupChatID) ก่อนทดสอบ');
  }
  const res = sendTelegramRaw_(chatId, message);
  if (!res.ok) {
    throw new Error('ส่งข้อความทดสอบไม่สำเร็จ: ' + (res.error || 'ตรวจสอบ Token หรือ Chat ID'));
  }
  appendAuditAs_(user.userId, 'TEST_TELEGRAM', 'Telegram', chatId, '', 'messageId=' + res.messageId);
  return { ok: true, messageId: res.messageId };
}

// ============================================================================
// 4. PHASE 3: CLASS LEADER HOMEWORK LOGGING
// ============================================================================

function getClassLeaderDashboard(sessionToken) {
  const user = requireAuth_(sessionToken, ['CLASS_LEADER', 'ADVISOR', 'ADMIN']);
  const ss = getSpreadsheet_();
  const settings = getSettings_();
  const classRoom = user.classRoom || settings.ClassRoom || APP.DEFAULT_CLASS;
  const year = String(settings.AcademicYear || APP.DEFAULT_YEAR);
  const sem = String(settings.Semester || APP.DEFAULT_SEMESTER);
  const todayStr = formatDateISO_(new Date());
  const nowStr = formatDateTimeISO_(new Date());

  const todaySchedule = getTodaySchedule_(year, sem, classRoom).filter(r => !isNonHomeworkScheduleSlot_(r));
  const weeklySchedule = getValidSchedule_(ss, year, sem, classRoom)
    .filter(r => !isNonHomeworkScheduleSlot_(r))
    .sort((a, b) => String(a.DayOfWeek).localeCompare(String(b.DayOfWeek)) || Number(a.PeriodNo) - Number(b.PeriodNo));
  const allHomework = getValidHomework_(ss, year, sem, classRoom);
  const todayHomework = allHomework.filter(h => h.HomeworkDate === todayStr && h.Status !== 'CANCELLED');
  const recentHomework = allHomework
    .filter(h => h.Status !== 'CANCELLED')
    .slice()
    .sort((a, b) => String(b.HomeworkDate).localeCompare(String(a.HomeworkDate)) || Number(b.PeriodNo) - Number(a.PeriodNo))
    .slice(0, 40);

  return {
    todayStr: todayStr,
    todayDayName: getThaiDayName_(new Date()),
    classRoom: classRoom,
    allowLeaderEditBeforeConfirm: String(settings.AllowLeaderEditBeforeConfirm || 'TRUE').toUpperCase() === 'TRUE',
    todaySchedule: todaySchedule,
    weeklySchedule: weeklySchedule,
    todayHomework: todayHomework,
    recentHomework: recentHomework
  };
}

function normalizeHomeworkFields_(payload, homeworkDate) {
  const assignType = cleanStr_(payload.AssignType || 'HOMEWORK').toUpperCase();
  const title = cleanStr_(payload.Title);
  const description = cleanStr_(payload.Description);
  const dueDate = cleanStr_(payload.DueDate);

  if (!['HOMEWORK', 'CLASSWORK', 'NO_HOMEWORK'].includes(assignType)) {
    throw new Error('ประเภทการมอบหมายไม่ถูกต้อง');
  }
  if (assignType === 'HOMEWORK' || assignType === 'CLASSWORK') {
    if (!title) throw new Error(assignType === 'CLASSWORK' ? 'กรุณากรอกหัวข้องานในชั้นเรียน' : 'กรุณากรอกหัวข้อการบ้าน');
    if (assignType === 'HOMEWORK' && !dueDate) throw new Error('กรุณาระบุวันและเวลาที่กำหนดส่ง');
  }

  return {
    assignType: assignType,
    finalTitle: assignType === 'NO_HOMEWORK' ? 'ไม่มีการบ้าน' : title,
    finalDesc: assignType === 'NO_HOMEWORK' ? (description || 'วันนี้ไม่มีการบ้านในคาบนี้') : description,
    finalDue: assignType === 'NO_HOMEWORK' ? '' : (dueDate || (assignType === 'CLASSWORK' ? homeworkDate + 'T16:00' : ''))
  };
}

function assertNoDuplicateHomeworkSlot_(existingList, params) {
  const sameSlot = existingList.filter(h =>
    h.HomeworkID !== (params.excludeId || '') &&
    h.HomeworkDate === params.homeworkDate &&
    String(h.PeriodNo) === String(params.periodNo) &&
    h.Status !== 'CANCELLED' &&
    ((params.subjectCode && h.SubjectCode)
      ? (h.SubjectCode === params.subjectCode)
      : (!params.subjectName || h.SubjectName === params.subjectName))
  );
  if (!sameSlot.length) return;

  if (params.assignType === 'NO_HOMEWORK') {
    throw new Error('มีรายการของวันที่ ' + params.homeworkDate + ' คาบที่ ' + params.periodNo + ' อยู่แล้ว (' + sameSlot[0].HomeworkID + ')');
  }
  const existingNone = sameSlot.find(h => h.AssignType === 'NO_HOMEWORK');
  if (existingNone) {
    throw new Error('วันที่ ' + params.homeworkDate + ' คาบที่ ' + params.periodNo + ' บันทึกเป็นไม่มีการบ้านไว้แล้ว กรุณาแก้ไขรายการเดิม (' + existingNone.HomeworkID + ')');
  }
  const normTitle = cleanStr_(params.finalTitle).toLowerCase();
  const exactDup = sameSlot.find(h =>
    h.AssignType === params.assignType &&
    cleanStr_(h.Title).toLowerCase() === normTitle
  );
  if (exactDup) {
    throw new Error('บันทึกงานหัวข้อ "' + params.finalTitle + '" ของวันที่ ' + params.homeworkDate + ' คาบที่ ' + params.periodNo + ' ไปแล้ว (' + exactDup.HomeworkID + ')');
  }
}

function saveHomeworkByLeader(payload, sessionToken) {
  const user = requireAuth_(sessionToken, ['CLASS_LEADER', 'ADVISOR', 'ADMIN']);
  if (!payload || typeof payload !== 'object') throw new Error('ข้อมูลการบ้านไม่ถูกต้อง');

  const settings = getSettings_();
  const classRoom = user.classRoom || settings.ClassRoom || APP.DEFAULT_CLASS;
  const year = String(settings.AcademicYear || APP.DEFAULT_YEAR);
  const sem = String(settings.Semester || APP.DEFAULT_SEMESTER);

  const homeworkDate = cleanStr_(payload.HomeworkDate) || formatDateISO_(new Date());
  const periodNo = String(payload.PeriodNo == null ? '' : payload.PeriodNo).trim();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(homeworkDate)) throw new Error('รูปแบบวันที่ไม่ถูกต้อง (YYYY-MM-DD)');
  if (periodNo === '' || !/^\d+$/.test(periodNo)) throw new Error('กรุณาเลือกคาบเรียน');
  const norm = normalizeHomeworkFields_(payload, homeworkDate);
  const assignType = norm.assignType;

  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const dayName = getThaiDayNameFromIso_(homeworkDate);
    const schedule = getValidSchedule_(ss, year, sem, classRoom);
    const slot = schedule.find(s => s.DayOfWeek === dayName && String(s.PeriodNo) === periodNo);
    if (slot && isNonHomeworkScheduleSlot_(slot)) {
      throw new Error('คาบที่เลือกเป็นคาบพักหรือกิจกรรมที่ไม่มีการบ้าน');
    }

    const subjectCode = cleanStr_(payload.SubjectCode || (slot ? slot.SubjectCode : ''));
    const subjectName = cleanStr_(payload.SubjectName || (slot ? slot.SubjectName : ''));
    if (!subjectName && !subjectCode) {
      throw new Error('คาบที่เลือกยังไม่มีข้อมูลรายวิชา กรุณาให้ครูที่ปรึกษาตรวจสอบตารางเรียน');
    }

    const hwSheet = ss.getSheetByName(APP.SHEETS.HOMEWORK);
    const existingList = getValidHomework_(ss, year, sem, classRoom);
    const editingId = cleanStr_(payload.HomeworkID);

    if (editingId) {
      const target = existingList.find(h => h.HomeworkID === editingId);
      if (!target) throw new Error('ไม่พบรายการการบ้านที่ต้องการแก้ไข');
      if (target.Status === 'CONFIRMED') {
        throw new Error('รายการนี้ครูผู้สอนยืนยันแล้ว ไม่สามารถแก้ไขได้');
      }
      if (user.role === 'CLASS_LEADER' && String(settings.AllowLeaderEditBeforeConfirm || 'TRUE').toUpperCase() === 'FALSE') {
        throw new Error('นโยบายห้องเรียนไม่อนุญาตให้แก้ไขรายการหลังบันทึก');
      }

      hwSheet.getRange(target._rowIndex, 12, 1, 4).setValues([[norm.finalTitle, norm.finalDesc, norm.finalDue, assignType]]);
      appendAuditAs_(user.userId, 'UPDATE_HOMEWORK_LEADER', 'Homework', editingId, JSON.stringify(target), JSON.stringify(payload));
      return { ok: true, homeworkId: editingId, updated: true };
    }

    // รองรับมากกว่า 1 งานต่อคาบ แต่ป้องกันการบันทึกซ้ำหัวข้อ/ประเภทเดียวกันในวันและคาบเดิม
    assertNoDuplicateHomeworkSlot_(existingList, {
      homeworkDate: homeworkDate,
      periodNo: periodNo,
      subjectCode: subjectCode,
      subjectName: subjectName,
      assignType: assignType,
      finalTitle: norm.finalTitle
    });

    const slotTeacherIds = slot ? parseIdList_(slot.TeacherID) : [];
    const teacherId = slotTeacherIds.length
      ? slotTeacherIds.join(',')
      : resolveTeacherIdForSubject_(ss, subjectCode, subjectName, slot ? slot.TeacherName : '', classRoom, year, sem);
    const homeworkId = 'HW-' + homeworkDate.replace(/-/g, '') + '-P' + periodNo + '-' + generateRandomToken_(4);
    const qrToken = 'KKS-' + generateRandomToken_(4) + '-' + generateRandomToken_(4);
    const finalTitle = norm.finalTitle;
    const finalDesc = norm.finalDesc;
    const finalDue = norm.finalDue;

    const creatorName = cleanStr_(String(user.displayName || user.userId).replace(/^(แอดมินห้อง|หัวหน้าห้อง)\s*·\s*/i, ''));
    const rowValues = [
      homeworkId, classRoom, year, sem, homeworkDate, dayName, Number(periodNo),
      subjectCode, subjectName, teacherId, creatorName,
      finalTitle, finalDesc, finalDue, assignType, qrToken, 'PENDING_TEACHER', '', ''
    ];
    hwSheet.appendRow(rowValues);
    appendAuditAs_(user.userId, 'CREATE_HOMEWORK', 'Homework', homeworkId, '', JSON.stringify(rowValues));

    // แจ้งเตือนเมื่อมีการบ้านใหม่ (ตามการตั้งค่า)
    let notifyResult = { sent: 0, skipped: 0 };
    if (String(settings.NewHomeworkAlert).toUpperCase() === 'TRUE') {
      notifyResult = notifyParentsForHomework_(ss, settings, {
        HomeworkID: homeworkId, ClassRoom: classRoom, HomeworkDate: homeworkDate,
        SubjectCode: subjectCode, SubjectName: subjectName, TeacherID: teacherId,
        Title: finalTitle, Description: finalDesc, DueDate: finalDue,
        AssignType: assignType, Status: 'PENDING_TEACHER'
      }, 'NEW_HOMEWORK');
    }

    return { ok: true, homeworkId: homeworkId, status: 'PENDING_TEACHER', notifyResult: notifyResult };
  });
}

function cancelHomeworkByLeader(homeworkId, sessionToken) {
  const user = requireAuth_(sessionToken, ['CLASS_LEADER', 'ADVISOR', 'ADMIN']);
  const hwId = cleanStr_(homeworkId);
  if (!hwId) throw new Error('ไม่พบรหัสการบ้าน');

  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const settings = getSettings_();
    const classRoom = user.classRoom || settings.ClassRoom || APP.DEFAULT_CLASS;
    const year = String(settings.AcademicYear || APP.DEFAULT_YEAR);
    const sem = String(settings.Semester || APP.DEFAULT_SEMESTER);
    const existingList = getValidHomework_(ss, year, sem, classRoom);
    const target = existingList.find(h => h.HomeworkID === hwId);
    if (!target) throw new Error('ไม่พบรายการการบ้านที่ต้องการยกเลิก');
    if (target.Status === 'CONFIRMED') {
      throw new Error('รายการนี้ครูผู้สอนยืนยันแล้ว ไม่สามารถยกเลิกได้');
    }
    if (user.role === 'CLASS_LEADER' && String(settings.AllowLeaderEditBeforeConfirm || 'TRUE').toUpperCase() === 'FALSE') {
      throw new Error('นโยบายห้องเรียนไม่อนุญาตให้แก้ไขหรือยกเลิกรายการหลังบันทึก');
    }

    const nowStr = formatDateTimeISO_(new Date());
    const actor = user.displayName || user.userId;
    const hwSheet = ss.getSheetByName(APP.SHEETS.HOMEWORK);
    hwSheet.getRange(target._rowIndex, 17, 1, 3).setValues([['CANCELLED', actor, nowStr]]);
    appendAuditAs_(user.userId, 'CANCEL_HOMEWORK_LEADER', 'Homework', hwId, target.Status, 'CANCELLED');
    return { ok: true, homeworkId: hwId };
  });
}

// ============================================================================
// 5. PHASE 4: TEACHER VERIFICATION, QR CODE & SUBMISSION STATUS
// ============================================================================

function getTeacherWorkspace(sessionToken) {
  const user = requireAuth_(sessionToken, ['TEACHER', 'ADVISOR', 'ADMIN']);
  const ss = getSpreadsheet_();
  const settings = getSettings_();
  const classRoom = user.classRoom || settings.ClassRoom || APP.DEFAULT_CLASS;
  const year = String(settings.AcademicYear || APP.DEFAULT_YEAR);
  const sem = String(settings.Semester || APP.DEFAULT_SEMESTER);

  const teachers = getValidTeachers_(ss);
  const subjects = getValidSubjects_(ss, year, sem, classRoom);
  const allHomework = getValidHomework_(ss, year, sem, classRoom);
  const students = getValidStudents_(ss, classRoom, false).filter(s => s.StudentStatus !== 'INACTIVE');
  const submissions = getValidSubmissions_(ss);

  const myTeacherId = user.teacherId || '';
  const myTeacherObj = teachers.find(t => t.teacherId === myTeacherId);
  const myTeacherName = myTeacherObj ? myTeacherObj.Name : (user.displayName || '');
  const scheduleRows = getValidSchedule_(ss, year, sem, classRoom);
  const mySubjects = subjects.filter(s => teacherIdInList_(s.TeacherID, myTeacherId));

  // ครูผู้สอนเห็นเฉพาะรายวิชา/คาบที่ตนเองรับผิดชอบ (รองรับครูมากกว่า 1 คนต่อวิชา และข้อมูลเดิมก่อนเพิ่มผู้สอนร่วม)
  const myHomework = allHomework.filter(hw =>
    isTeacherAssignedToHomework_(myTeacherId, myTeacherName, hw, scheduleRows, mySubjects)
  );

  const subByHw = {};
  submissions.forEach(sub => {
    if (!subByHw[sub.HomeworkID]) subByHw[sub.HomeworkID] = [];
    subByHw[sub.HomeworkID].push(sub);
  });

  const enrichedHw = myHomework.map(hw => {
    const subs = subByHw[hw.HomeworkID] || [];
    const counts = { PENDING: 0, SUBMITTED: 0, LATE: 0, EXEMPTED: 0 };
    subs.forEach(s => { if (counts[s.SubmissionStatus] !== undefined) counts[s.SubmissionStatus]++; });
    return Object.assign({}, hw, {
      submissionCounts: counts,
      totalTracked: subs.length
    });
  }).sort((a, b) => String(b.HomeworkDate).localeCompare(String(a.HomeworkDate)) || Number(b.PeriodNo) - Number(a.PeriodNo));

  const myScheduleSlots = scheduleRows.filter(r =>
    !isNonHomeworkScheduleSlot_(r) && (
      teacherIdInList_(r.TeacherID, myTeacherId) ||
      (myTeacherName && teacherMatchesScheduleName_(myTeacherName, r.TeacherName)) ||
      mySubjects.some(s => (r.SubjectCode && s.SubjectCode === r.SubjectCode) || (r.SubjectName && s.SubjectName === r.SubjectName))
    )
  );

  return {
    teacherId: myTeacherId,
    todayStr: formatDateISO_(new Date()),
    canVerifySubmissions: Boolean(user.canVerifySubmissions && myTeacherId),
    subjects: mySubjects,
    myScheduleSlots: myScheduleSlots,
    pendingHomework: enrichedHw.filter(h => h.Status === 'PENDING_TEACHER' || h.Status === 'DRAFT'),
    confirmedHomework: enrichedHw.filter(h => h.Status === 'CONFIRMED'),
    students: students.map(s => ({
      studentNo: s['เลขที่'],
      studentId: s['เลขประจำตัวนักเรียน'],
      displayName: formatStudentName_(s),
      classRoom: s['ชั้นห้อง']
    })),
    teachers: teachers.map(t => ({ teacherId: t.teacherId, Name: t.Name, role: t.role, status: t.status, group: t.group }))
  };
}

function confirmHomeworkByTeacher(payload, sessionToken) {
  const user = requireAuth_(sessionToken, ['TEACHER', 'ADVISOR', 'ADMIN']);
  if (!payload || !payload.HomeworkID) throw new Error('ไม่พบรหัสการบ้าน');
  if (!user.teacherId || !user.canVerifySubmissions) {
    throw new Error('บัญชีนี้ไม่มีสิทธิ์ยืนยันในฐานะครูผู้สอนรายวิชา');
  }

  const hwId = cleanStr_(payload.HomeworkID);
  const decision = cleanStr_(payload.Status || 'CONFIRMED').toUpperCase();
  if (!['CONFIRMED', 'CANCELLED'].includes(decision)) {
    throw new Error('สถานะยืนยันไม่ถูกต้อง');
  }

  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const settings = getSettings_();
    const allHw = getValidHomework_(ss, '', '', '');
    const hw = allHw.find(h => h.HomeworkID === hwId);
    if (!hw) throw new Error('ไม่พบรายการการบ้าน ' + hwId);

    assertTeacherOwnsHomework_(ss, user, hw, settings);

    const assignType = cleanStr_(payload.AssignType || hw.AssignType).toUpperCase();
    const title = assignType === 'NO_HOMEWORK' ? 'ไม่มีการบ้าน' : cleanStr_(payload.Title || hw.Title);
    const description = cleanStr_(payload.Description != null ? payload.Description : hw.Description);
    const dueDate = assignType === 'NO_HOMEWORK' ? '' : cleanStr_(payload.DueDate != null ? payload.DueDate : hw.DueDate);

    if (decision === 'CONFIRMED' && assignType === 'HOMEWORK' && (!title || !dueDate)) {
      throw new Error('กรุณาระบุหัวข้อการบ้านและกำหนดส่งให้ครบถ้วนก่อนยืนยัน');
    }
    if (decision === 'CONFIRMED' && assignType === 'CLASSWORK' && !title) {
      throw new Error('กรุณาระบุหัวข้องานในชั้นเรียนก่อนยืนยัน');
    }

    const nowStr = formatDateTimeISO_(new Date());
    const verifiedBy = user.displayName || user.teacherId;
    const hwSheet = ss.getSheetByName(APP.SHEETS.HOMEWORK);
    hwSheet.getRange(hw._rowIndex, 12, 1, 8).setValues([[
      title, description, dueDate, assignType, hw.QRToken || ('KKS-' + generateRandomToken_(4) + '-' + generateRandomToken_(4)),
      decision, verifiedBy, nowStr
    ]]);

    // หากยืนยันว่าเป็น HOMEWORK หรือ CLASSWORK ให้สร้าง SubmissionStatus เริ่มต้น = PENDING
    if (decision === 'CONFIRMED' && (assignType === 'HOMEWORK' || assignType === 'CLASSWORK')) {
      initializePendingSubmissions_(ss, hwId, hw.ClassRoom);
    }

    appendAuditAs_(user.userId, 'TEACHER_' + decision + '_HW', 'Homework', hwId, hw.Status, decision);

    let notifyResult = { sent: 0, skipped: 0 };
    if (String(settings.HomeworkConfirmedAlert || 'TRUE').toUpperCase() === 'TRUE') {
      if (decision === 'CONFIRMED') {
        notifyResult = notifyParentsForHomework_(ss, settings, Object.assign({}, hw, {
          Title: title, Description: description, DueDate: dueDate, AssignType: assignType, Status: decision, VerifiedBy: verifiedBy
        }), 'HOMEWORK_CONFIRMED');
      } else if (decision === 'CANCELLED' && hw.Status === 'CONFIRMED') {
        notifyResult = notifyParentsForHomework_(ss, settings, Object.assign({}, hw, {
          Title: title, Description: description, DueDate: dueDate, AssignType: assignType, Status: decision, VerifiedBy: verifiedBy
        }), 'HOMEWORK_CANCELLED');
      }
    }

    return { ok: true, homeworkId: hwId, status: decision, notifyResult: notifyResult };
  });
}

function saveHomeworkByTeacher(payload, sessionToken) {
  const user = requireAuth_(sessionToken, ['TEACHER', 'ADVISOR', 'ADMIN']);
  if (!payload || typeof payload !== 'object') throw new Error('ข้อมูลการบ้านไม่ถูกต้อง');
  if (!user.teacherId || !user.canVerifySubmissions) {
    throw new Error('บัญชีนี้ไม่มีสิทธิ์เพิ่มหรือแก้ไขการบ้านในฐานะครูผู้สอนรายวิชา');
  }

  const settings = getSettings_();
  const classRoom = user.classRoom || settings.ClassRoom || APP.DEFAULT_CLASS;
  const year = String(settings.AcademicYear || APP.DEFAULT_YEAR);
  const sem = String(settings.Semester || APP.DEFAULT_SEMESTER);

  const homeworkDate = cleanStr_(payload.HomeworkDate) || formatDateISO_(new Date());
  const periodNo = String(payload.PeriodNo == null ? '' : payload.PeriodNo).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(homeworkDate)) throw new Error('รูปแบบวันที่ไม่ถูกต้อง (YYYY-MM-DD)');
  if (periodNo === '' || !/^\d+$/.test(periodNo)) throw new Error('กรุณาเลือกคาบเรียน');

  const norm = normalizeHomeworkFields_(payload, homeworkDate);
  const assignType = norm.assignType;

  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const dayName = getThaiDayNameFromIso_(homeworkDate);
    const schedule = getValidSchedule_(ss, year, sem, classRoom);
    const teachers = getValidTeachers_(ss);
    const tObj = teachers.find(t => t.teacherId === user.teacherId);
    const tName = tObj ? tObj.Name : (user.displayName || '');
    const mySubjects = getValidSubjects_(ss, year, sem, classRoom).filter(s => teacherIdInList_(s.TeacherID, user.teacherId));

    const slot = schedule.find(s => s.DayOfWeek === dayName && String(s.PeriodNo) === periodNo);
    if (slot && isNonHomeworkScheduleSlot_(slot)) {
      throw new Error('คาบที่เลือกเป็นคาบพักหรือกิจกรรมที่ไม่มีการบ้าน');
    }
    const reqCode = cleanStr_(payload.SubjectCode);
    const reqName = cleanStr_(payload.SubjectName);
    const matchedSub = mySubjects.find(s =>
      (reqCode && s.SubjectCode === reqCode) || (reqName && s.SubjectName === reqName)
    );
    const subjectCode = reqCode || (matchedSub ? matchedSub.SubjectCode : (slot ? slot.SubjectCode : ''));
    const subjectName = reqName || (matchedSub ? matchedSub.SubjectName : (slot ? slot.SubjectName : ''));
    if (!subjectCode && !subjectName) {
      throw new Error('กรุณาเลือกรายวิชาที่ต้องการมอบหมาย');
    }

    const hwSheet = ss.getSheetByName(APP.SHEETS.HOMEWORK);
    const existingList = getValidHomework_(ss, year, sem, classRoom);
    const editingId = cleanStr_(payload.HomeworkID);

    if (editingId) {
      const target = getValidHomework_(ss, '', '', '').find(h => h.HomeworkID === editingId);
      if (!target) throw new Error('ไม่พบรายการการบ้านที่ต้องการแก้ไข');
      assertTeacherOwnsHomework_(ss, user, target, settings);

      const targetProbe = { SubjectCode: subjectCode, SubjectName: subjectName, DayOfWeek: dayName, PeriodNo: periodNo, TeacherID: '' };
      if (!isTeacherAssignedToHomework_(user.teacherId, tName, targetProbe, schedule, mySubjects)) {
        throw new Error('ไม่มีสิทธิ์ย้ายรายการไปยังรายวิชาที่ไม่ได้รับผิดชอบ');
      }

      assertNoDuplicateHomeworkSlot_(existingList, {
        excludeId: editingId,
        homeworkDate: homeworkDate,
        periodNo: periodNo,
        subjectCode: subjectCode,
        subjectName: subjectName,
        assignType: assignType,
        finalTitle: norm.finalTitle
      });

      const finalStatus = target.Status === 'CONFIRMED' ? 'CONFIRMED' : (payload.confirmNow ? 'CONFIRMED' : (target.Status || 'CONFIRMED'));
      const verifiedBy = finalStatus === 'CONFIRMED' ? (target.VerifiedBy || (user.displayName || user.teacherId)) : (target.VerifiedBy || '');
      const verifiedAt = finalStatus === 'CONFIRMED' ? (target.VerifiedAt || formatDateTimeISO_(new Date())) : (target.VerifiedAt || '');
      const qrToken = target.QRToken || ('KKS-' + generateRandomToken_(4) + '-' + generateRandomToken_(4));
      const resolvedTid = resolveTeacherIdForSubject_(ss, subjectCode, subjectName, slot ? slot.TeacherName : '', target.ClassRoom, target.AcademicYear, target.Semester) || target.TeacherID || user.teacherId;

      hwSheet.getRange(target._rowIndex, 5, 1, 6).setValues([[
        homeworkDate, dayName, Number(periodNo), subjectCode, subjectName, resolvedTid
      ]]);
      hwSheet.getRange(target._rowIndex, 12, 1, 8).setValues([[
        norm.finalTitle, norm.finalDesc, norm.finalDue, assignType, qrToken, finalStatus, verifiedBy, verifiedAt
      ]]);

      if (finalStatus === 'CONFIRMED' && (assignType === 'HOMEWORK' || assignType === 'CLASSWORK')) {
        initializePendingSubmissions_(ss, editingId, target.ClassRoom);
      }

      appendAuditAs_(user.userId, 'TEACHER_UPDATE_HW', 'Homework', editingId, JSON.stringify(target), JSON.stringify(payload));

      let notifyResult = { sent: 0, skipped: 0 };
      if (finalStatus === 'CONFIRMED' && String(settings.HomeworkConfirmedAlert || 'TRUE').toUpperCase() === 'TRUE') {
        notifyResult = notifyParentsForHomework_(ss, settings, {
          HomeworkID: editingId,
          ClassRoom: target.ClassRoom,
          HomeworkDate: homeworkDate,
          PeriodNo: periodNo,
          SubjectCode: subjectCode,
          SubjectName: subjectName,
          TeacherID: resolvedTid,
          Title: norm.finalTitle,
          Description: norm.finalDesc,
          DueDate: norm.finalDue,
          AssignType: assignType,
          Status: finalStatus,
          VerifiedBy: verifiedBy
        }, 'HOMEWORK_UPDATED');
      }

      return { ok: true, homeworkId: editingId, updated: true, status: finalStatus, notifyResult: notifyResult };
    }

    // สร้างใหม่โดยครูผู้สอน -> ตรวจสอบสิทธิ์รายวิชา + ป้องกันซ้ำวัน/คาบเดียวกัน + ยืนยันอัตโนมัติ (CONFIRMED)
    const createProbe = { SubjectCode: subjectCode, SubjectName: subjectName, DayOfWeek: dayName, PeriodNo: periodNo, TeacherID: '' };
    if (!isTeacherAssignedToHomework_(user.teacherId, tName, createProbe, schedule, mySubjects)) {
      throw new Error('ไม่มีสิทธิ์เพิ่มการบ้านในรายวิชาที่ไม่ได้รับผิดชอบ');
    }

    assertNoDuplicateHomeworkSlot_(existingList, {
      homeworkDate: homeworkDate,
      periodNo: periodNo,
      subjectCode: subjectCode,
      subjectName: subjectName,
      assignType: assignType,
      finalTitle: norm.finalTitle
    });

    const resolvedIds = parseIdList_(resolveTeacherIdForSubject_(ss, subjectCode, subjectName, slot ? slot.TeacherName : '', classRoom, year, sem));
    if (resolvedIds.indexOf(user.teacherId) === -1) resolvedIds.push(user.teacherId);
    const teacherId = resolvedIds.join(',');

    const homeworkId = 'HW-' + homeworkDate.replace(/-/g, '') + '-P' + periodNo + '-' + generateRandomToken_(4);
    const qrToken = 'KKS-' + generateRandomToken_(4) + '-' + generateRandomToken_(4);
    const nowStr = formatDateTimeISO_(new Date());
    const verifiedBy = user.displayName || user.teacherId;

    const rowValues = [
      homeworkId, classRoom, year, sem, homeworkDate, dayName, Number(periodNo),
      subjectCode, subjectName, teacherId, verifiedBy,
      norm.finalTitle, norm.finalDesc, norm.finalDue, assignType, qrToken, 'CONFIRMED', verifiedBy, nowStr
    ];
    hwSheet.appendRow(rowValues);

    if (assignType === 'HOMEWORK' || assignType === 'CLASSWORK') {
      initializePendingSubmissions_(ss, homeworkId, classRoom);
    }

    appendAuditAs_(user.userId, 'TEACHER_CREATE_HW', 'Homework', homeworkId, '', JSON.stringify(rowValues));

    let notifyResult = { sent: 0, skipped: 0 };
    if (String(settings.HomeworkConfirmedAlert || 'TRUE').toUpperCase() === 'TRUE') {
      notifyResult = notifyParentsForHomework_(ss, settings, {
        HomeworkID: homeworkId, ClassRoom: classRoom, HomeworkDate: homeworkDate,
        SubjectCode: subjectCode, SubjectName: subjectName, TeacherID: teacherId,
        Title: norm.finalTitle, Description: norm.finalDesc, DueDate: norm.finalDue,
        AssignType: assignType, Status: 'CONFIRMED', VerifiedBy: verifiedBy
      }, 'HOMEWORK_CONFIRMED');
    }

    return { ok: true, homeworkId: homeworkId, status: 'CONFIRMED', notifyResult: notifyResult };
  });
}

function getHomeworkSubmissionsForTeacher(homeworkId, sessionToken) {
  const user = requireAuth_(sessionToken, ['TEACHER', 'ADVISOR', 'ADMIN']);
  if (!user.teacherId || !user.canVerifySubmissions) {
    throw new Error('ไม่มีสิทธิ์เข้าถึงการตรวจงานรายวิชา');
  }
  const ss = getSpreadsheet_();
  const settings = getSettings_();
  const hw = getValidHomework_(ss, '', '', '').find(h => h.HomeworkID === cleanStr_(homeworkId));
  if (!hw) throw new Error('ไม่พบรายการการบ้าน');
  assertTeacherOwnsHomework_(ss, user, hw, settings);

  const students = getValidStudents_(ss, hw.ClassRoom, false).filter(s => s.StudentStatus !== 'INACTIVE');
  const subs = getValidSubmissions_(ss).filter(s => s.HomeworkID === hw.HomeworkID);
  const subMap = {};
  subs.forEach(s => { subMap[s.StudentID] = s; });

  const passTokens = ensureStudentPassTokens_(students, hw.ClassRoom);

  const list = students.map(s => {
    const sid = s['เลขประจำตัวนักเรียน'];
    const sub = subMap[sid];
    return {
      studentNo: s['เลขที่'],
      studentId: sid,
      displayName: formatStudentName_(s),
      passToken: passTokens[sid],
      submissionId: sub ? sub.SubmissionID : '',
      submissionStatus: sub ? sub.SubmissionStatus : 'PENDING',
      submittedAt: sub ? sub.SubmittedAt : '',
      verifiedBy: sub ? sub.VerifiedBy : '',
      verifiedAt: sub ? sub.VerifiedAt : '',
      remark: sub ? sub.Remark : ''
    };
  }).sort((a, b) => Number(a.studentNo) - Number(b.studentNo));

  return { homework: hw, rows: list };
}

function rotateHomeworkQrToken(homeworkId, sessionToken) {
  const user = requireAuth_(sessionToken, ['TEACHER', 'ADVISOR', 'ADMIN']);
  if (!user.teacherId || !user.canVerifySubmissions) throw new Error('ไม่มีสิทธิ์สร้าง QR Code');
  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const settings = getSettings_();
    const hw = getValidHomework_(ss, '', '', '').find(h => h.HomeworkID === cleanStr_(homeworkId));
    if (!hw) throw new Error('ไม่พบรายการการบ้าน');
    assertTeacherOwnsHomework_(ss, user, hw, settings);

    const newToken = 'KKS-' + generateRandomToken_(4) + '-' + generateRandomToken_(4);
    ss.getSheetByName(APP.SHEETS.HOMEWORK).getRange(hw._rowIndex, 16).setValue(newToken);
    appendAuditAs_(user.userId, 'ROTATE_HW_QR', 'Homework', hw.HomeworkID, hw.QRToken, newToken);
    return { ok: true, qrToken: newToken };
  });
}

function lookupQrCodeForTeacher(homeworkId, tokenInput, sessionToken) {
  const user = requireAuth_(sessionToken, ['TEACHER', 'ADVISOR', 'ADMIN']);
  if (!user.teacherId || !user.canVerifySubmissions) throw new Error('ไม่มีสิทธิ์ตรวจสอบ QR Code');

  const token = cleanStr_(tokenInput).toUpperCase();
  if (!token) throw new Error('กรุณาสแกน QR Code หรือกรอกรหัสอ้างอิง');

  const ss = getSpreadsheet_();
  const settings = getSettings_();
  const hw = getValidHomework_(ss, '', '', '').find(h => h.HomeworkID === cleanStr_(homeworkId));
  if (!hw) throw new Error('ไม่พบรายการการบ้าน');
  assertTeacherOwnsHomework_(ss, user, hw, settings);
  if (hw.Status !== 'CONFIRMED') throw new Error('กรุณายืนยันรายการการบ้านก่อนตรวจสอบการส่งงาน');

  const tokenMap = getStudentPassTokenStore_();
  const resolved = tokenMap[token];
  if (!resolved || resolved.classRoom !== hw.ClassRoom) {
    throw new Error('ไม่พบรหัสอ้างอิง/QR Token นี้ในห้องเรียน ' + hw.ClassRoom);
  }

  const student = findStudentById_(ss, resolved.studentId);
  if (!student || student.StudentStatus === 'INACTIVE') {
    throw new Error('นักเรียนไม่อยู่ในสถานะใช้งาน');
  }

  const sub = getValidSubmissions_(ss).find(s => s.HomeworkID === hw.HomeworkID && s.StudentID === resolved.studentId);
  return {
    ok: true,
    homeworkId: hw.HomeworkID,
    subjectName: hw.SubjectName,
    homeworkTitle: hw.Title,
    token: token,
    studentNo: student['เลขที่'],
    displayName: formatStudentName_(student),
    // ส่งคืนเฉพาะข้อมูลที่จำเป็นต่อการยืนยัน ไม่ฝัง StudentID ลงใน QR
    studentRefKey: token,
    currentStatus: sub ? sub.SubmissionStatus : 'PENDING',
    verifiedBy: sub ? sub.VerifiedBy : '',
    verifiedAt: sub ? sub.VerifiedAt : ''
  };
}

function confirmSubmissionByTeacher(payload, sessionToken) {
  const user = requireAuth_(sessionToken, ['TEACHER', 'ADVISOR', 'ADMIN']);
  if (!user.teacherId || !user.canVerifySubmissions) {
    throw new Error('ไม่มีสิทธิ์ยืนยันสถานะการส่งงาน');
  }
  if (!payload || !payload.HomeworkID) throw new Error('ข้อมูลการยืนยันไม่ครบถ้วน');

  const hwId = cleanStr_(payload.HomeworkID);
  const newStatus = cleanStr_(payload.SubmissionStatus || 'SUBMITTED').toUpperCase();
  const remark = cleanStr_(payload.Remark);
  const forceUpdate = Boolean(payload.forceUpdate);
  if (!['SUBMITTED', 'LATE', 'EXEMPTED', 'PENDING'].includes(newStatus)) {
    throw new Error('สถานะการส่งงานไม่ถูกต้อง');
  }

  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const settings = getSettings_();
    const hw = getValidHomework_(ss, '', '', '').find(h => h.HomeworkID === hwId);
    if (!hw) throw new Error('ไม่พบรายการการบ้าน');
    assertTeacherOwnsHomework_(ss, user, hw, settings);
    if (hw.Status !== 'CONFIRMED') throw new Error('รายการการบ้านนี้ยังไม่ผ่านการยืนยันจากครูผู้สอน');

    let targetStudentId = cleanStr_(payload.StudentID);
    if (!targetStudentId && payload.studentRefKey) {
      const tokenMap = getStudentPassTokenStore_();
      const rec = tokenMap[cleanStr_(payload.studentRefKey).toUpperCase()];
      if (rec && rec.classRoom === hw.ClassRoom) {
        targetStudentId = rec.studentId;
      }
    }
    if (!targetStudentId) throw new Error('ไม่พบข้อมูลนักเรียนสำหรับยืนยัน');

    const student = findStudentById_(ss, targetStudentId);
    if (!student || student['ชั้นห้อง'] !== hw.ClassRoom) {
      throw new Error('นักเรียนไม่ได้อยู่ในห้องเรียนของการบ้านนี้');
    }

    const subSheet = ss.getSheetByName(APP.SHEETS.SUBMISSIONS);
    const existing = getValidSubmissions_(ss).find(s => s.HomeworkID === hwId && s.StudentID === targetStudentId);

    // ป้องกันการยืนยันซ้ำโดยไม่ตั้งใจ
    if (existing && existing.SubmissionStatus === newStatus && newStatus !== 'PENDING' && !forceUpdate) {
      return {
        ok: false,
        duplicate: true,
        message: 'นักเรียน ' + formatStudentName_(student) + ' ได้รับการยืนยันสถานะ ' + newStatus + ' ไปแล้วเมื่อ ' + (existing.VerifiedAt || '-')
      };
    }

    const nowStr = formatDateTimeISO_(new Date());
    const verifiedBy = user.displayName || user.teacherId;
    const submittedAt = newStatus === 'PENDING' ? '' : (existing && existing.SubmittedAt ? existing.SubmittedAt : nowStr);
    const subId = existing ? existing.SubmissionID : ('SUB-' + generateRandomToken_(8));

    const prevStatus = existing ? existing.SubmissionStatus : 'PENDING';
    const isCorrection = Boolean(existing && prevStatus !== 'PENDING' && prevStatus !== newStatus);

    if (existing) {
      subSheet.getRange(existing._rowIndex, 4, 1, 5).setValues([[newStatus, submittedAt, verifiedBy, nowStr, remark]]);
      appendAuditAs_(user.userId, 'CONFIRM_SUBMISSION', 'SubmissionStatus', subId, existing.SubmissionStatus, newStatus);
    } else {
      const nextRow = Math.max(2, subSheet.getLastRow() + 1);
      subSheet.getRange(nextRow, 3).setNumberFormat('@');
      subSheet.getRange(nextRow, 1, 1, 8).setValues([[subId, hwId, targetStudentId, newStatus, submittedAt, verifiedBy, nowStr, remark]]);
      subSheet.getRange(nextRow, 3).setNumberFormat('@').setValue(targetStudentId);
      appendAuditAs_(user.userId, 'CREATE_SUBMISSION', 'SubmissionStatus', subId, '', newStatus);
    }

    let notifyResult = { sent: 0, skipped: 0 };
    if ((newStatus !== 'PENDING' || isCorrection) && String(settings.SubmissionStatusAlert).toUpperCase() === 'TRUE') {
      notifyResult = notifyGroupSubjectSubmissionSummary_(ss, settings, hw, isCorrection);
    }

    return {
      ok: true,
      submissionId: subId,
      studentName: formatStudentName_(student),
      status: newStatus,
      verifiedBy: verifiedBy,
      verifiedAt: nowStr,
      notifyResult: notifyResult
    };
  });
}

function authenticateTeacherSigner_(ss, username, password, defaultClass) {
  const idStr = cleanStr_(username);
  const pwd = String(password == null ? '' : password).trim();
  if (!idStr || !pwd) {
    throw new Error('กรุณากรอก Username และรหัสผ่านของครูผู้สอนเพื่อยืนยันการบันทึก');
  }

  let matchedTeacher = null;
  const creds = getCredentialStore_();
  Object.keys(creds).forEach(key => {
    const rec = creds[key];
    if (!rec || !rec.active) return;
    if (!['TEACHER', 'ADVISOR', 'ADMIN'].includes(rec.role)) return;
    const idMatch = (rec.identifier || '').toLowerCase() === idStr.toLowerCase() ||
      (rec.refId || '').toLowerCase() === idStr.toLowerCase();
    if (idMatch && verifySecret_(pwd, rec.salt, rec.hash)) {
      const tRow = findTeacherByEmailOrId_(ss, rec.refId || rec.identifier);
      if (tRow) matchedTeacher = tRow;
    }
  });

  if (!matchedTeacher) {
    const tMatch = findTeacherByEmailOrId_(ss, idStr);
    if (tMatch && verifySheetPassword_(pwd, tMatch.password)) {
      matchedTeacher = tMatch;
    }
  }

  if (!matchedTeacher) {
    appendAudit_('ASSIST_TEACHER_AUTH_FAILED', 'Auth', idStr, '', 'Invalid teacher credentials');
    throw new Error('Username หรือรหัสผ่านครูผู้สอนไม่ถูกต้อง');
  }
  if (matchedTeacher.status !== 'ACTIVE') {
    throw new Error('บัญชีครูผู้สอนถูกระงับการใช้งาน');
  }
  const flags = resolveTeacherRoleFlags_(matchedTeacher.role);
  if (!flags.canVerifySubmissions) {
    throw new Error('บัญชีนี้ไม่ใช่สิทธิ์ครูผู้สอนรายวิชา ไม่สามารถยืนยันการส่งงานได้');
  }

  return {
    userId: matchedTeacher.teacherId,
    teacherId: matchedTeacher.teacherId,
    role: 'TEACHER',
    canVerifySubmissions: true,
    classRoom: defaultClass,
    displayName: matchedTeacher.Name || matchedTeacher.teacherId
  };
}

function applyBatchSubmissionsCore_(ss, settings, hw, actorUser, verifierUser, payload, auditAction) {
  const hwId = hw.HomeworkID;
  const newStatus = cleanStr_(payload.SubmissionStatus || 'SUBMITTED').toUpperCase();
  const remark = cleanStr_(payload.Remark);
  const forceUpdate = Boolean(payload.forceUpdate);
  if (!['SUBMITTED', 'LATE', 'EXEMPTED', 'PENDING'].includes(newStatus)) {
    throw new Error('สถานะการส่งงานไม่ถูกต้อง');
  }

  const students = getValidStudents_(ss, hw.ClassRoom, false).filter(s => s.StudentStatus !== 'INACTIVE');
  const stuMap = {};
  students.forEach(s => { stuMap[s['เลขประจำตัวนักเรียน']] = s; });

  const subSheet = ss.getSheetByName(APP.SHEETS.SUBMISSIONS);
  const existingList = getValidSubmissions_(ss).filter(s => s.HomeworkID === hwId);
  const existingMap = {};
  existingList.forEach(s => { existingMap[s.StudentID] = s; });

  const nowStr = formatDateTimeISO_(new Date());
  const verifiedBy = verifierUser.displayName || verifierUser.teacherId;
  const uniqueIds = Array.from(new Set(payload.StudentIDs.map(cleanStr_).filter(Boolean)));
  const toInsert = [];
  const notifiedItems = [];
  let updatedCount = 0;
  let skippedCount = 0;
  let hasCorrection = false;

  uniqueIds.forEach(sid => {
    const student = stuMap[sid];
    if (!student) return;
    const existing = existingMap[sid];
    const prevStatus = existing ? existing.SubmissionStatus : 'PENDING';
    if (existing && prevStatus === newStatus && !forceUpdate) {
      skippedCount++;
      return;
    }
    if (prevStatus !== 'PENDING' && prevStatus !== newStatus) {
      hasCorrection = true;
    }
    const submittedAt = newStatus === 'PENDING' ? '' : (existing && existing.SubmittedAt ? existing.SubmittedAt : nowStr);
    if (existing) {
      subSheet.getRange(existing._rowIndex, 4, 1, 5).setValues([[newStatus, submittedAt, verifiedBy, nowStr, remark]]);
    } else {
      toInsert.push(['SUB-' + generateRandomToken_(8), hwId, sid, newStatus, submittedAt, verifiedBy, nowStr, remark]);
    }
    updatedCount++;
    notifiedItems.push({ student: student, prevStatus: prevStatus });
  });

  if (toInsert.length) {
    const startRow = Math.max(2, subSheet.getLastRow() + 1);
    subSheet.getRange(startRow, 3, toInsert.length, 1).setNumberFormat('@');
    subSheet.getRange(startRow, 1, toInsert.length, 8).setValues(toInsert);
    for (let i = 0; i < toInsert.length; i++) {
      subSheet.getRange(startRow + i, 3).setNumberFormat('@').setValue(toInsert[i][2]);
    }
  }

  let notifyResult = { sent: 0, skipped: 0 };
  if (updatedCount > 0 && (newStatus !== 'PENDING' || hasCorrection) && String(settings.SubmissionStatusAlert).toUpperCase() === 'TRUE') {
    notifyResult = notifyGroupSubjectSubmissionSummary_(ss, settings, hw, hasCorrection);
  }

  const auditDetail = 'status=' + newStatus + ', updated=' + updatedCount + ', skipped=' + skippedCount +
    ', verifier=' + verifierUser.teacherId + (actorUser && actorUser.userId !== verifierUser.userId ? ', assistedBy=' + actorUser.userId : '');
  appendAuditAs_(verifierUser.userId, auditAction || 'BATCH_CONFIRM_SUBMISSION', 'SubmissionStatus', hwId, '', auditDetail);
  return {
    ok: true,
    updatedCount: updatedCount,
    skippedCount: skippedCount,
    status: newStatus,
    verifiedBy: verifiedBy,
    notifyResult: notifyResult
  };
}

function confirmSubmissionsBatchByTeacher(payload, sessionToken) {
  const user = requireAuth_(sessionToken, ['TEACHER', 'ADVISOR', 'ADMIN']);
  if (!user.teacherId || !user.canVerifySubmissions) {
    throw new Error('ไม่มีสิทธิ์ยืนยันสถานะการส่งงาน');
  }
  if (!payload || !payload.HomeworkID || !Array.isArray(payload.StudentIDs) || !payload.StudentIDs.length) {
    throw new Error('กรุณาเลือกนักเรียนอย่างน้อย 1 คน');
  }

  const hwId = cleanStr_(payload.HomeworkID);
  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const settings = getSettings_();
    const hw = getValidHomework_(ss, '', '', '').find(h => h.HomeworkID === hwId);
    if (!hw) throw new Error('ไม่พบรายการการบ้าน');
    assertTeacherOwnsHomework_(ss, user, hw, settings);
    if (hw.Status !== 'CONFIRMED') throw new Error('รายการการบ้านนี้ยังไม่ผ่านการยืนยันจากครูผู้สอน');

    return applyBatchSubmissionsCore_(ss, settings, hw, user, user, payload, 'BATCH_CONFIRM_SUBMISSION');
  });
}

function getClassLeaderAssistData(sessionToken) {
  const user = requireAuth_(sessionToken, ['CLASS_LEADER', 'ADVISOR', 'ADMIN']);
  const ss = getSpreadsheet_();
  const settings = getSettings_();
  const classRoom = user.classRoom || settings.ClassRoom || APP.DEFAULT_CLASS;
  const year = String(settings.AcademicYear || APP.DEFAULT_YEAR);
  const sem = String(settings.Semester || APP.DEFAULT_SEMESTER);

  const rawSubs = getValidSubjects_(ss, year, sem, classRoom);
  const subMap = {};
  const subjects = [];
  rawSubs.forEach(s => {
    const key = (s.SubjectCode || '') + '|' + (s.SubjectName || '');
    if (subMap[key]) return;
    subMap[key] = true;
    subjects.push({
      SubjectCode: s.SubjectCode || s.SubjectName,
      SubjectName: s.SubjectName || s.SubjectCode
    });
  });

  const homework = getValidHomework_(ss, year, sem, classRoom)
    .filter(h => h.Status === 'CONFIRMED' && (h.AssignType === 'HOMEWORK' || h.AssignType === 'CLASSWORK'))
    .sort((a, b) => String(b.HomeworkDate).localeCompare(String(a.HomeworkDate)) || Number(b.PeriodNo) - Number(a.PeriodNo))
    .map(h => ({
      HomeworkID: h.HomeworkID,
      HomeworkDate: h.HomeworkDate,
      PeriodNo: h.PeriodNo,
      SubjectCode: h.SubjectCode,
      SubjectName: h.SubjectName,
      Title: h.Title,
      AssignType: h.AssignType,
      DueDate: h.DueDate
    }));

  return {
    classRoom: classRoom,
    subjects: subjects,
    homework: homework
  };
}

function getHomeworkRosterForLeaderAssist(homeworkId, sessionToken) {
  const user = requireAuth_(sessionToken, ['CLASS_LEADER', 'ADVISOR', 'ADMIN']);
  const ss = getSpreadsheet_();
  const settings = getSettings_();
  const classRoom = user.classRoom || settings.ClassRoom || APP.DEFAULT_CLASS;
  const hw = getValidHomework_(ss, '', '', '').find(h => h.HomeworkID === cleanStr_(homeworkId));
  if (!hw || hw.ClassRoom !== classRoom) throw new Error('ไม่พบรายการการบ้านในห้องเรียนของท่าน');
  if (hw.Status !== 'CONFIRMED' || hw.AssignType === 'NO_HOMEWORK') {
    throw new Error('รายการนี้ยังไม่ยืนยันหรือเป็นรายการที่ไม่มีการบ้าน');
  }

  const students = getValidStudents_(ss, classRoom, false)
    .filter(s => s.StudentStatus !== 'INACTIVE')
    .sort((a, b) => Number(a['เลขที่']) - Number(b['เลขที่']));
  const subs = getValidSubmissions_(ss).filter(s => s.HomeworkID === hw.HomeworkID);
  const subMap = {};
  subs.forEach(s => { subMap[s.StudentID] = s; });

  const rows = students.map(s => {
    const sid = s['เลขประจำตัวนักเรียน'];
    const sub = subMap[sid];
    return {
      studentNo: s['เลขที่'],
      studentId: sid,
      displayName: formatStudentName_(s),
      submissionStatus: sub ? sub.SubmissionStatus : 'PENDING',
      verifiedAt: sub ? sub.VerifiedAt : '',
      verifiedBy: sub ? sub.VerifiedBy : ''
    };
  });

  return {
    homework: {
      HomeworkID: hw.HomeworkID,
      SubjectCode: hw.SubjectCode,
      SubjectName: hw.SubjectName,
      Title: hw.Title,
      HomeworkDate: hw.HomeworkDate,
      PeriodNo: hw.PeriodNo
    },
    rows: rows
  };
}

function lookupAssistQrCode(homeworkId, qrCode, sessionToken) {
  const user = requireAuth_(sessionToken, ['CLASS_LEADER', 'ADVISOR', 'ADMIN']);
  const ss = getSpreadsheet_();
  const settings = getSettings_();
  const classRoom = user.classRoom || settings.ClassRoom || APP.DEFAULT_CLASS;
  const hw = getValidHomework_(ss, '', '', '').find(h => h.HomeworkID === cleanStr_(homeworkId));
  if (!hw || hw.ClassRoom !== classRoom) throw new Error('ไม่พบรายการการบ้านในห้องเรียนของท่าน');
  if (hw.Status !== 'CONFIRMED') throw new Error('รายการนี้ยังไม่ผ่านการยืนยันจากครูผู้สอน');

  const code = cleanStr_(qrCode).toUpperCase();
  if (!code) throw new Error('กรุณาสแกน QR หรือกรอกรหัสอ้างอิง');
  const tokenMap = getStudentPassTokenStore_();
  const rec = tokenMap[code];
  if (!rec || rec.classRoom !== classRoom) {
    throw new Error('รหัสอ้างอิง QR ไม่ถูกต้องหรือไม่อยู่ในห้องเรียนนี้');
  }
  const student = findStudentById_(ss, rec.studentId);
  if (!student || student.StudentStatus === 'INACTIVE') {
    throw new Error('ไม่พบข้อมูลนักเรียนที่เปิดใช้งาน');
  }
  return {
    studentId: rec.studentId,
    studentNo: student['เลขที่'],
    displayName: formatStudentName_(student)
  };
}

function saveAssistedSubmissionsByTeacher(payload, sessionToken) {
  const user = requireAuth_(sessionToken, ['CLASS_LEADER', 'ADVISOR', 'ADMIN']);
  if (!payload || !payload.HomeworkID || !Array.isArray(payload.StudentIDs) || !payload.StudentIDs.length) {
    throw new Error('กรุณาเลือกรายชื่อเพื่อนที่ต้องการบันทึกอย่างน้อย 1 คน');
  }

  const hwId = cleanStr_(payload.HomeworkID);
  const classRoom = user.classRoom || APP.DEFAULT_CLASS;

  return withScriptLock_(() => {
    const ss = getSpreadsheet_();
    const settings = getSettings_();
    const hw = getValidHomework_(ss, '', '', '').find(h => h.HomeworkID === hwId);
    if (!hw || hw.ClassRoom !== (user.classRoom || settings.ClassRoom || classRoom)) {
      throw new Error('ไม่พบรายการการบ้านในห้องเรียนของท่าน');
    }
    if (hw.Status !== 'CONFIRMED') {
      throw new Error('รายการการบ้านนี้ยังไม่ผ่านการยืนยันจากครูผู้สอน');
    }

    // บังคับตรวจสอบ Username และรหัสผ่านของครูผู้สอนฝั่ง Server ทุกครั้งก่อนบันทึก
    const verifier = authenticateTeacherSigner_(
      ss,
      payload.teacherUsername,
      payload.teacherPassword,
      hw.ClassRoom
    );
    assertTeacherOwnsHomework_(ss, verifier, hw, settings);

    return applyBatchSubmissionsCore_(
      ss,
      settings,
      hw,
      user,
      verifier,
      payload,
      'ASSIST_TEACHER_CONFIRM_SUBMISSION'
    );
  });
}

// ============================================================================
// 6. PHASE 5: TELEGRAM GROUP NOTIFICATIONS & DAILY SUMMARY
// ============================================================================

function handleTelegramUpdate_(update) {
  const msg = update && update.message;
  if (!msg || !msg.chat || !msg.chat.id) return;

  const chatId = String(msg.chat.id);
  const chatType = String(msg.chat.type || 'private');
  const isGroup = chatType === 'group' || chatType === 'supergroup';
  const text = String(msg.text || '').trim();
  const cmd = text.split(/\s+/)[0].split('@')[0].toLowerCase();

  // รองรับคำสั่งภายในกลุ่มผู้ปกครองรวม (Group / Supergroup)
  if (isGroup) {
    const settings = getSettings_();
    if (cmd === '/chatid' || cmd === '/start') {
      sendTelegramRaw_(chatId,
        '🏫 Smart Homework Alert (' + (settings.SchoolName || APP.DEFAULT_SCHOOL) + ')\n' +
        '📌 Group Chat ID ของกลุ่มนี้คือ:\n' + chatId + '\n\n' +
        'ให้ครูที่ปรึกษานำรหัสนี้ไปกรอกในเมนู "ตั้งค่าระบบ > Telegram Group Chat ID" เพื่อเปิดแจ้งเตือนกลุ่มผู้ปกครองรวม');
      return;
    }
    if (cmd === '/summary' || cmd === '/status') {
      if (cleanStr_(settings.TelegramGroupChatID) !== chatId) {
        sendTelegramRaw_(chatId, '⚠️ กลุ่มนี้ยังไม่ได้ผูกเป็นกลุ่มผู้ปกครองในระบบ (Chat ID: ' + chatId + ')');
        return;
      }
      const ss = getSpreadsheet_();
      sendTelegramRaw_(chatId, buildGroupDailySummaryMessage_(ss, settings));
      return;
    }
    return; // ไม่ตอบข้อความสนทนาทั่วไปในกลุ่มผู้ปกครอง
  }

  if (cmd === '/chatid') {
    sendTelegramRaw_(chatId, '🔑 Chat ID ของแชทนี้คือ: ' + chatId);
    return;
  }

  sendTelegramRaw_(chatId,
    '📢 ระบบ Smart Homework Alert ส่งการแจ้งเตือนผ่านกลุ่ม Telegram ผู้ปกครองของห้องเรียนเท่านั้น\n' +
    'หากต้องการตั้งค่ากลุ่ม กรุณาเชิญบอทเข้ากลุ่มผู้ปกครองแล้วพิมพ์ /chatid ในกลุ่ม');
}

function sendDailySummaryNow(sessionToken) {
  const user = requireAdvisor_(sessionToken);
  const res = runDailySummaryCore_(true);
  appendAuditAs_(user.userId, 'MANUAL_DAILY_SUMMARY', 'NotificationLog', formatDateISO_(new Date()), '', JSON.stringify(res));
  return res;
}

function runDailySummaryTrigger() {
  const settings = getSettings_();
  if (String(settings.DailySummaryEnabled).toUpperCase() !== 'TRUE') return;
  runDailySummaryCore_(false);
}

function formatThaiDueDateTime_(raw) {
  const s = cleanStr_(raw);
  if (!s || s === '-') return '-';
  const datePart = formatThaiShortDate_(s);
  const timeMatch = s.match(/[T ](\d{2}:\d{2})/);
  return timeMatch ? (datePart + ' เวลา ' + timeMatch[1] + ' น.') : datePart;
}

function runOverdueAlertTrigger() {
  const settings = getSettings_();
  if (String(settings.LateHomeworkAlert).toUpperCase() !== 'TRUE') return;
  const ss = getSpreadsheet_();
  const year = String(settings.AcademicYear || APP.DEFAULT_YEAR);
  const sem = String(settings.Semester || APP.DEFAULT_SEMESTER);
  const cls = settings.ClassRoom || APP.DEFAULT_CLASS;
  const now = new Date();
  const nowStr = formatDateTimeISO_(now);
  const todayStr = formatDateISO_(now);
  const cutoffDateStr = formatDateISO_(new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000));
  const groupChatId = cleanStr_(settings.TelegramGroupChatID);
  const privacyMode = String(settings.GroupPrivacyMode || 'SUMMARY_ONLY').toUpperCase();
  if (!groupChatId) return;

  const overdueHw = getValidHomework_(ss, year, sem, cls).filter(h =>
    h.Status === 'CONFIRMED' &&
    (h.AssignType === 'HOMEWORK' || h.AssignType === 'CLASSWORK') &&
    isHomeworkPastDue_(h.DueDate, nowStr) &&
    String(h.DueDate || '').slice(0, 10) >= cutoffDateStr
  );
  if (!overdueHw.length) return;

  const subs = getValidSubmissions_(ss);
  const students = getValidStudents_(ss, cls, false).filter(s => s.StudentStatus !== 'INACTIVE');

  overdueHw.forEach(hw => {
    const pendingNos = [];
    students.forEach(stu => {
      const sid = stu['เลขประจำตัวนักเรียน'];
      const sub = subs.find(s => s.HomeworkID === hw.HomeworkID && s.StudentID === sid);
      if (!sub || !['SUBMITTED', 'LATE', 'EXEMPTED'].includes(sub.SubmissionStatus)) {
        pendingNos.push(stu['เลขที่'] || '-');
      }
    });
    if (!pendingNos.length) return;

    const detailLine = privacyMode === 'STUDENT_NO_ONLY'
      ? '🔢 เลขที่ที่ยังไม่พบการยืนยันส่ง (' + pendingNos.length + ' คน): ' + pendingNos.join(', ')
      : '👥 จำนวนนักเรียนที่ยังไม่พบการยืนยันส่ง: ' + pendingNos.length + ' / ' + students.length + ' คน';
    const msg = '⏰ แจ้งเตือนงานเลยกำหนดส่ง\n' +
      (settings.SchoolName || APP.DEFAULT_SCHOOL) + ' · ชั้น ' + cls + '\n\n' +
      '📌 วิชา: ' + hw.SubjectName + '\n' +
      '📝 การบ้าน: ' + hw.Title + '\n' +
      '📅 กำหนดส่ง: ' + formatThaiDueDateTime_(hw.DueDate) + '\n' +
      detailLine + '\n\n' +
      'โปรดติดตามการทำงานของบุตรหลานและสอบถามเพิ่มเติมในกลุ่มผู้ปกครอง';
    sendIdempotentTelegram_(ss, {
      parentId: 'GROUP',
      chatId: groupChatId,
      studentId: 'ALL',
      homeworkId: hw.HomeworkID,
      type: 'LATE_HOMEWORK',
      idempotencyKey: 'GROUP_LATE_HOMEWORK:' + cls + ':' + hw.HomeworkID + ':' + todayStr,
      message: msg
    });
  });
}

function runDailySummaryCore_(ignoreScheduleTime) {
  const ss = getSpreadsheet_();
  const settings = getSettings_();
  if (!ignoreScheduleTime && String(settings.DailySummaryEnabled).toUpperCase() !== 'TRUE') {
    return { sent: 0, skipped: 0, reason: 'disabled' };
  }
  const todayStr = formatDateISO_(new Date());
  const cls = settings.ClassRoom || APP.DEFAULT_CLASS;
  const groupChatId = cleanStr_(settings.TelegramGroupChatID);

  let sent = 0;
  let skipped = 0;

  if (groupChatId) {
    const groupMsg = buildGroupDailySummaryMessage_(ss, settings);
    const res = sendIdempotentTelegram_(ss, {
      parentId: 'GROUP',
      chatId: groupChatId,
      studentId: 'ALL',
      homeworkId: 'DAILY-' + todayStr,
      type: 'DAILY_SUMMARY',
      idempotencyKey: 'GROUP_DAILY_SUMMARY:' + cls + ':' + todayStr,
      message: groupMsg
    });
    if (res.sent) sent++;
    else skipped++;
  }

  return { ok: true, sent: sent, skipped: skipped, date: todayStr, mode: 'GROUP' };
}

function buildGroupDailySummaryMessage_(ss, settings) {
  const todayStr = formatDateISO_(new Date());
  const nowStr = formatDateTimeISO_(new Date());
  const year = String(settings.AcademicYear || APP.DEFAULT_YEAR);
  const sem = String(settings.Semester || APP.DEFAULT_SEMESTER);
  const cls = settings.ClassRoom || APP.DEFAULT_CLASS;

  const allHw = getValidHomework_(ss, year, sem, cls).filter(h => h.Status !== 'CANCELLED');
  const todayHw = allHw.filter(h => h.HomeworkDate === todayStr);
  const students = getValidStudents_(ss, cls, false).filter(s => s.StudentStatus !== 'INACTIVE');
  const subs = getValidSubmissions_(ss);

  const confirmedWithHw = todayHw.filter(h => h.Status === 'CONFIRMED' && h.AssignType === 'HOMEWORK');
  const confirmedClasswork = todayHw.filter(h => h.Status === 'CONFIRMED' && h.AssignType === 'CLASSWORK');
  const confirmedNoHw = todayHw.filter(h => h.Status === 'CONFIRMED' && h.AssignType === 'NO_HOMEWORK');
  const pendingTeacher = todayHw.filter(h => h.Status === 'PENDING_TEACHER' || h.Status === 'DRAFT');

  let doneCount = 0;
  let awaitingCheckCount = 0;
  let overdueCount = 0;

  allHw.filter(h => h.Status === 'CONFIRMED' && (h.AssignType === 'HOMEWORK' || h.AssignType === 'CLASSWORK')).forEach(hw => {
    const isPastDue = isHomeworkPastDue_(hw.DueDate, nowStr);
    const hwSubs = subs.filter(s => s.HomeworkID === hw.HomeworkID);
    const subMap = {};
    hwSubs.forEach(s => { subMap[s.StudentID] = s.SubmissionStatus; });
    students.forEach(stu => {
      const st = subMap[stu['เลขประจำตัวนักเรียน']] || 'PENDING';
      if (['SUBMITTED', 'LATE', 'EXEMPTED'].includes(st)) {
        if (hw.HomeworkDate === todayStr) doneCount++;
      } else if (isPastDue) {
        overdueCount++;
      } else if (hw.HomeworkDate === todayStr) {
        awaitingCheckCount++;
      }
    });
  });

  const lines = [
    '📊 สรุปการบ้านประจำวัน (กลุ่มผู้ปกครอง · ' + todayStr + ')',
    (settings.SchoolName || APP.DEFAULT_SCHOOL) + ' · ชั้น ' + cls,
    '',
    '📝 วิชาที่มีการบ้านวันนี้ (' + confirmedWithHw.length + '):',
    confirmedWithHw.length ? confirmedWithHw.map(h => '• ' + h.SubjectName + ': ' + h.Title + ' (ส่ง ' + h.DueDate + ')').join('\n') : '• ไม่มี',
    '',
    '🏫 วิชาที่มีงานในชั้นเรียนวันนี้ (' + confirmedClasswork.length + '):',
    confirmedClasswork.length ? confirmedClasswork.map(h => '• ' + h.SubjectName + ': ' + h.Title + (h.DueDate ? ' (ส่ง ' + h.DueDate + ')' : '')).join('\n') : '• ไม่มี',
    '',
    '✅ วิชาที่ไม่มีการบ้านวันนี้ (' + confirmedNoHw.length + '):',
    confirmedNoHw.length ? confirmedNoHw.map(h => '• ' + h.SubjectName).join('\n') : '• ไม่มี',
    '',
    '⏳ รายการที่รอครูผู้สอนตรวจสอบ (' + pendingTeacher.length + '):',
    pendingTeacher.length ? pendingTeacher.map(h => '• [รอครูยืนยัน] ' + h.SubjectName + ': ' + h.Title).join('\n') : '• ไม่มี',
    '',
    '📈 ภาพรวมการส่งงานของห้อง (เฉพาะรายการที่ครูยืนยันแล้ว):',
    '• ส่งแล้ว / ยกเว้น (งานวันนี้): ' + doneCount + ' รายการ',
    '• รอครูตรวจสอบการส่ง (งานวันนี้): ' + awaitingCheckCount + ' รายการ',
    '• งานที่เลยกำหนดและยังไม่พบการยืนยันส่ง: ' + overdueCount + ' รายการ',
    '',
    'ℹ️ สรุปภาพรวมการบ้านประจำวันของห้องเรียน (แจ้งเตือนผ่านกลุ่ม Telegram ผู้ปกครองเท่านั้น)'
  ];
  return lines.join('\n');
}

function notifyParentsForHomework_(ss, settings, hw, type) {
  const groupChatId = cleanStr_(settings.TelegramGroupChatID);
  if (!groupChatId) {
    return { sent: 0, skipped: 0 };
  }

  const teachers = getValidTeachers_(ss);
  const teacherNamesResolved = parseIdList_(hw.TeacherID)
    .map(id => { const t = teachers.find(x => x.teacherId === id); return t ? t.Name : id; })
    .filter(Boolean)
    .join(', ');
  const teacherName = teacherNamesResolved || hw.TeacherID || '-';

  const headerMap = {
    HOMEWORK_CONFIRMED: '✅ ยืนยันรายการการบ้าน/งานจากครูผู้สอน',
    HOMEWORK_UPDATED: '📝 แก้ไขข้อมูลการบ้าน/กิจกรรมจากครูผู้สอน',
    HOMEWORK_CANCELLED: '🚫 ยกเลิกรายการการบ้าน/กิจกรรมจากครูผู้สอน',
    NEW_HOMEWORK: '📚 Smart Homework Alert (บันทึกใหม่ · รอครูยืนยัน)'
  };
  const header = headerMap[type] || headerMap.NEW_HOMEWORK;
  const typeLabel = hw.AssignType === 'CLASSWORK' ? 'งานในชั้นเรียน' : (hw.AssignType === 'NO_HOMEWORK' ? 'ไม่มีการบ้าน' : 'การบ้าน');
  const titleLine = hw.AssignType === 'NO_HOMEWORK' ? 'ไม่มีการบ้านในคาบนี้' : hw.Title;
  const dueLine = hw.AssignType === 'NO_HOMEWORK' ? '-' : formatThaiDueDateTime_(hw.DueDate);
  const descText = cleanStr_(hw.Description);

  const defaultMsg = header + '\n' +
    (settings.SchoolName || APP.DEFAULT_SCHOOL) + '\n' +
    'ชั้น ' + hw.ClassRoom + '\n\n' +
    '📌 วิชา: ' + hw.SubjectName + '\n' +
    (hw.HomeworkDate ? ('📆 วันที่/คาบ: ' + formatThaiShortDate_(hw.HomeworkDate) + (hw.PeriodNo !== '' && hw.PeriodNo != null ? ' · คาบ ' + hw.PeriodNo : '') + '\n') : '') +
    '👨‍🏫 ครูผู้สอน: ' + teacherName + '\n' +
    '📝 ' + typeLabel + ': ' + titleLine + '\n' +
    (descText && hw.AssignType !== 'NO_HOMEWORK' ? ('📄 รายละเอียด: ' + descText + '\n') : '') +
    '📅 กำหนดส่ง: ' + dueLine + '\n\n' +
    'โปรดตรวจสอบและติดตามการทำงานของนักเรียน';

  const customTpl = (type === 'HOMEWORK_CONFIRMED') ? settings.TplHomeworkConfirmed : (type === 'NEW_HOMEWORK' ? settings.TplNewHomework : '');
  const msg = customTpl ? applyMessageTemplate_(customTpl, {
    SchoolName: settings.SchoolName || APP.DEFAULT_SCHOOL,
    ClassRoom: hw.ClassRoom,
    SubjectCode: hw.SubjectCode || '-',
    SubjectName: hw.SubjectName,
    TeacherName: teacherName,
    Title: titleLine,
    Description: hw.Description || '-',
    DueDate: dueLine
  }) : defaultMsg;

  let sent = 0;
  let skipped = 0;
  const editSuffix = (type === 'HOMEWORK_UPDATED' || type === 'HOMEWORK_CANCELLED')
    ? ':' + hashSecret_([hw.HomeworkDate, hw.PeriodNo, hw.SubjectCode, hw.SubjectName, hw.Title, hw.Description, hw.DueDate, hw.AssignType, hw.Status].join('|'), hw.HomeworkID).slice(0, 12)
    : '';

  const res = sendIdempotentTelegram_(ss, {
    parentId: 'GROUP',
    chatId: groupChatId,
    studentId: 'ALL',
    homeworkId: hw.HomeworkID,
    type: type,
    idempotencyKey: 'GROUP_' + type + ':' + hw.ClassRoom + ':' + hw.HomeworkID + editSuffix,
    message: msg
  });
  if (res.sent) sent++;
  else skipped++;

  return { sent: sent, skipped: skipped };
}

function formatThaiShortDate_(iso) {
  const m = String(iso || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return String(iso || '-');
  const months = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
  const yr = Number(m[1]);
  const beYr = yr < 2400 ? yr + 543 : yr;
  return Number(m[3]) + ' ' + (months[Number(m[2]) - 1] || m[2]) + ' ' + beYr;
}

function notifyGroupSubjectSubmissionSummary_(ss, settings, hw, isCorrection) {
  const groupChatId = cleanStr_(settings.TelegramGroupChatID);
  if (!groupChatId) {
    return { sent: 0, skipped: 0 };
  }

  const classRoom = hw.ClassRoom || settings.ClassRoom || APP.DEFAULT_CLASS;
  const year = String(hw.AcademicYear || settings.AcademicYear || APP.DEFAULT_YEAR);
  const sem = String(hw.Semester || settings.Semester || APP.DEFAULT_SEMESTER);

  const students = getValidStudents_(ss, classRoom, false)
    .filter(s => s.StudentStatus !== 'INACTIVE')
    .sort((a, b) => Number(a['เลขที่']) - Number(b['เลขที่']));
  if (!students.length) return { sent: 0, skipped: 0 };

  const allHw = getValidHomework_(ss, year, sem, classRoom);
  const subjectCode = cleanStr_(hw.SubjectCode);
  const subjectName = cleanStr_(hw.SubjectName);
  const subjectHw = allHw
    .filter(h =>
      h.Status === 'CONFIRMED' &&
      (h.AssignType === 'HOMEWORK' || h.AssignType === 'CLASSWORK') &&
      ((subjectCode && h.SubjectCode) ? (h.SubjectCode === subjectCode) : Boolean(subjectName && h.SubjectName === subjectName))
    )
    .sort((a, b) => String(a.HomeworkDate).localeCompare(String(b.HomeworkDate)) || Number(a.PeriodNo) - Number(b.PeriodNo));

  if (!subjectHw.length) return { sent: 0, skipped: 0 };

  const allSubs = getValidSubmissions_(ss);
  const subMap = {};
  allSubs.forEach(s => { subMap[s.HomeworkID + '|' + s.StudentID] = s.SubmissionStatus; });

  const blocks = [];
  const sigParts = [];

  subjectHw.forEach((item, idx) => {
    const statusPerStudent = students.map(stu => subMap[item.HomeworkID + '|' + stu['เลขประจำตัวนักเรียน']] || 'PENDING');
    const pendingStudents = students.filter((stu, i) => !['SUBMITTED', 'LATE', 'EXEMPTED'].includes(statusPerStudent[i]));
    const pendingFirstNames = pendingStudents.map(stu => cleanStr_(stu['ชื่อ']) || formatStudentName_(stu));
    const doneCount = students.length - pendingStudents.length;

    const lineTitle = (idx + 1) + '. ' + (item.Title || '-') + ' (' + formatThaiShortDate_(item.HomeworkDate) + ')';
    const lineBody = pendingFirstNames.length
      ? ('   ส่งแล้ว ' + doneCount + '/' + students.length + ' คน · ยังไม่ได้ส่ง ' + pendingFirstNames.length + ' คน\n' +
         '   รายชื่อนักเรียนที่ยังไม่ได้ส่ง: ' + pendingFirstNames.join(', '))
      : ('   ✅ ส่งครบทุกคนแล้ว (' + students.length + '/' + students.length + ' คน)');

    blocks.push(lineTitle + '\n' + lineBody);
    sigParts.push(item.HomeworkID + ':' + statusPerStudent.join(','));
  });

  const subjectDisplay = (subjectCode && subjectName && subjectCode !== subjectName)
    ? (subjectCode + ' ' + subjectName)
    : (subjectName || subjectCode || '-');
  const titleBanner = isCorrection ? '🔄 อัปเดต/แก้ไขสถานะการส่งงานรายวิชา' : '📋 สรุปสถานะการส่งงานรายวิชา';
  const header = titleBanner + '\n' +
    (settings.SchoolName || APP.DEFAULT_SCHOOL) + ' · ชั้น ' + classRoom + '\n' +
    '📚 วิชา: ' + subjectDisplay + '\n\n';

  // แบ่งข้อความหากเกินขีดจำกัด Telegram (4096 ตัวอักษร)
  const maxBodyLen = 3600;
  const chunks = [];
  let current = '';
  blocks.forEach(block => {
    const candidate = current ? (current + '\n\n' + block) : block;
    if (candidate.length > maxBodyLen && current) {
      chunks.push(current);
      current = block;
    } else {
      current = candidate;
    }
  });
  if (current) chunks.push(current);

  const subjectKey = subjectCode || subjectName || hw.HomeworkID;
  const stateHash = hashSecret_(sigParts.join('|') + (isCorrection ? ':CORR' : ''), subjectKey).slice(0, 16);
  let sent = 0;
  let skipped = 0;

  chunks.forEach((body, idx) => {
    const partHeader = chunks.length > 1 ? header.replace('\n\n', ' (ส่วน ' + (idx + 1) + '/' + chunks.length + ')\n\n') : header;
    const res = sendIdempotentTelegram_(ss, {
      parentId: 'GROUP',
      chatId: groupChatId,
      studentId: 'ALL',
      homeworkId: hw.HomeworkID,
      type: 'SUBMISSION_SUBJECT_SUMMARY',
      idempotencyKey: 'GROUP_SUB_SUMMARY:' + classRoom + ':' + subjectKey + ':' + stateHash + (chunks.length > 1 ? ':P' + (idx + 1) : ''),
      message: partHeader + body
    });
    if (res.sent) sent++;
    else skipped++;
  });

  return { sent: sent, skipped: skipped };
}

function sendIdempotentTelegram_(ss, params) {
  const logSheet = ss.getSheetByName(APP.SHEETS.NOTIFICATIONS);
  const existingLogs = getValidNotifications_(ss);
  const alreadySent = existingLogs.find(l => l.IdempotencyKey === params.idempotencyKey && l.SendStatus === 'SENT');
  if (alreadySent) {
    return { sent: false, duplicate: true };
  }

  const sendRes = sendTelegramRaw_(params.chatId, params.message);
  const notifId = 'NTF-' + generateRandomToken_(8);
  const nowStr = formatDateTimeISO_(new Date());

  const nextRow = Math.max(2, logSheet.getLastRow() + 1);
  logSheet.getRange(nextRow, 3).setNumberFormat('@');
  logSheet.getRange(nextRow, 1, 1, 10).setValues([[
    notifId,
    params.parentId,
    params.studentId,
    params.homeworkId,
    params.type,
    params.message,
    nowStr,
    sendRes.ok ? 'SENT' : 'FAILED',
    sendRes.ok ? String(sendRes.messageId || '') : ('ERR: ' + String(sendRes.error || 'send failed').slice(0, 120)),
    params.idempotencyKey
  ]]);
  logSheet.getRange(nextRow, 3).setNumberFormat('@').setValue(params.studentId);

  return { sent: sendRes.ok, duplicate: false };
}

function sendTelegramRaw_(chatId, text) {
  const token = getTelegramToken_();
  if (!token) {
    return { ok: false, error: 'TELEGRAM_BOT_TOKEN not configured' };
  }
  const res = callTelegramApi_('sendMessage', {
    chat_id: String(chatId),
    text: String(text)
  });
  if (res.ok && res.result) {
    return { ok: true, messageId: res.result.message_id };
  }
  return { ok: false, error: res.description || 'Telegram API error' };
}

function callTelegramApi_(method, payload) {
  const token = getTelegramToken_();
  if (!token) return { ok: false, description: 'Token not configured' };
  try {
    const url = 'https://api.telegram.org/bot' + token + '/' + method;
    const resp = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify(payload || {}),
      muteHttpExceptions: true
    });
    return JSON.parse(resp.getContentText() || '{}');
  } catch (err) {
    return { ok: false, description: sanitizeError_(err) };
  }
}

function syncDailySummaryTrigger_(settings) {
  try {
    const triggers = ScriptApp.getProjectTriggers();
    triggers.forEach(t => {
      if (t.getHandlerFunction() === 'runDailySummaryTrigger' || t.getHandlerFunction() === 'runOverdueAlertTrigger') {
        ScriptApp.deleteTrigger(t);
      }
    });

    if (String(settings.DailySummaryEnabled).toUpperCase() === 'TRUE') {
      const timeStr = String(settings.DailySummaryTime || '18:00');
      const parts = timeStr.split(':');
      const hour = Math.min(23, Math.max(0, Number(parts[0]) || 18));
      ScriptApp.newTrigger('runDailySummaryTrigger')
        .timeBased()
        .everyDays(1)
        .atHour(hour)
        .inTimezone(APP.TIMEZONE)
        .create();
    }
    if (String(settings.LateHomeworkAlert).toUpperCase() === 'TRUE') {
      ScriptApp.newTrigger('runOverdueAlertTrigger')
        .timeBased()
        .everyDays(1)
        .atHour(19)
        .inTimezone(APP.TIMEZONE)
        .create();
    }
  } catch (err) {
    safeLogError_('syncDailySummaryTrigger_', err);
  }
}

// ============================================================================
// 7. PHASE 6: ADVISOR DASHBOARD & 7 REPORTS + EXPORT
// ============================================================================

function getAdvisorDashboardData(sessionToken) {
  const user = requireAdvisor_(sessionToken);
  const ss = getSpreadsheet_();
  const settings = getSettings_();
  const cls = settings.ClassRoom || user.classRoom || APP.DEFAULT_CLASS;
  const year = String(settings.AcademicYear || APP.DEFAULT_YEAR);
  const sem = String(settings.Semester || APP.DEFAULT_SEMESTER);
  const todayStr = formatDateISO_(new Date());
  const nowStr = formatDateTimeISO_(new Date());

  const students = getValidStudents_(ss, cls, false).filter(s => s.StudentStatus !== 'INACTIVE');
  const homework = getValidHomework_(ss, year, sem, cls).filter(h => h.Status !== 'CANCELLED');
  const subs = getValidSubmissions_(ss);

  const todayHw = homework.filter(h => h.HomeworkDate === todayStr);
  const confirmedHw = homework.filter(h => h.Status === 'CONFIRMED' && (h.AssignType === 'HOMEWORK' || h.AssignType === 'CLASSWORK'));
  const confirmedHwIds = new Set(confirmedHw.map(h => h.HomeworkID));

  const activeStuIds = new Set(students.map(s => s['เลขประจำตัวนักเรียน']));
  let submittedCount = 0;
  let missingAfterDueCount = 0;

  confirmedHw.forEach(hw => {
    const isPastDue = isHomeworkPastDue_(hw.DueDate, nowStr);
    students.forEach(stu => {
      const sid = stu['เลขประจำตัวนักเรียน'];
      const sub = subs.find(s => s.HomeworkID === hw.HomeworkID && s.StudentID === sid);
      if (sub && ['SUBMITTED', 'LATE', 'EXEMPTED'].includes(sub.SubmissionStatus)) {
        submittedCount++;
      } else if (isPastDue) {
        missingAfterDueCount++;
      }
    });
  });

  // นับจำนวนการส่งงานทั้งหมดที่ยืนยันแล้ว (ไม่นับ PENDING เป็นไม่ส่ง)
  const verifiedSubRows = subs.filter(s =>
    confirmedHwIds.has(s.HomeworkID) &&
    activeStuIds.has(s.StudentID) &&
    ['SUBMITTED', 'LATE', 'EXEMPTED'].includes(s.SubmissionStatus)
  ).length;

  return {
    meta: {
      schoolName: settings.SchoolName || APP.DEFAULT_SCHOOL,
      classRoom: cls,
      academicYear: year,
      semester: sem,
      todayStr: todayStr,
      todayDayName: getThaiDayName_(new Date())
    },
    kpis: {
      totalStudents: students.length,
      todayHomework: todayHw.filter(h => h.AssignType === 'HOMEWORK' || h.AssignType === 'CLASSWORK').length,
      todayNoHomework: todayHw.filter(h => h.AssignType === 'NO_HOMEWORK').length,
      confirmedHomework: homework.filter(h => h.Status === 'CONFIRMED').length,
      pendingTeacherHomework: homework.filter(h => h.Status === 'PENDING_TEACHER' || h.Status === 'DRAFT').length,
      submittedEntries: verifiedSubRows || submittedCount,
      overdueUnverifiedEntries: missingAfterDueCount
    },
    todaySchedule: getTodaySchedule_(year, sem, cls),
    weeklySchedule: getValidSchedule_(ss, year, sem, cls).sort((a, b) => Number(a.PeriodNo) - Number(b.PeriodNo)),
    todayHomework: todayHw,
    pendingHomework: homework.filter(h => h.Status === 'PENDING_TEACHER' || h.Status === 'DRAFT')
  };
}

function getReportData(reportType, filters, sessionToken) {
  const user = requireAuth_(sessionToken, ['ADVISOR', 'ADMIN', 'TEACHER']);
  const ss = getSpreadsheet_();
  const settings = getSettings_();
  const f = filters || {};
  // ครูผู้สอนถูกจำกัดอยู่ในห้องที่ผูกกับบัญชี ส่วนครูที่ปรึกษา/ผู้ดูแลเลือกห้องจากตัวกรองได้
  const requestedClass = cleanStr_(f.classRoom);
  const cls = user.role === 'TEACHER'
    ? (user.classRoom || settings.ClassRoom || APP.DEFAULT_CLASS)
    : (requestedClass || settings.ClassRoom || user.classRoom || APP.DEFAULT_CLASS);
  const year = String(settings.AcademicYear || APP.DEFAULT_YEAR);
  const sem = String(settings.Semester || APP.DEFAULT_SEMESTER);

  // ครูผู้สอนดูรายงานเฉพาะรายวิชาตนเองเท่านั้น
  if (user.role === 'TEACHER' && reportType === 'notifications') {
    throw new Error('รายงานนี้สงวนสิทธิ์เฉพาะครูที่ปรึกษาและผู้ดูแลระบบ');
  }

  const students = getValidStudents_(ss, cls, false)
    .filter(s => s.StudentStatus !== 'INACTIVE')
    .sort((a, b) => Number(a['เลขที่']) - Number(b['เลขที่']));
  const teachers = getValidTeachers_(ss);
  const teacherMap = {};
  teachers.forEach(t => { teacherMap[t.teacherId] = t.Name; });
  const stuMap = {};
  students.forEach(s => { stuMap[s['เลขประจำตัวนักเรียน']] = s; });

  let homework = getValidHomework_(ss, year, sem, cls).filter(h => h.Status !== 'CANCELLED');
  if (user.role === 'TEACHER') {
    const mySubjects = getValidSubjects_(ss, year, sem, cls).filter(s => teacherIdInList_(s.TeacherID, user.teacherId));
    const myTeacherObj = teachers.find(t => t.teacherId === user.teacherId);
    const myTeacherName = myTeacherObj ? myTeacherObj.Name : (user.displayName || '');
    const scheduleRows = getValidSchedule_(ss, year, sem, cls);
    homework = homework.filter(h => isTeacherAssignedToHomework_(user.teacherId, myTeacherName, h, scheduleRows, mySubjects));
  }
  const reportSubjects = getValidSubjects_(ss, year, sem, cls)
    .filter(s => user.role !== 'TEACHER' || teacherIdInList_(s.TeacherID, user.teacherId))
    .map(s => ({ SubjectCode: cleanStr_(s.SubjectCode), SubjectName: cleanStr_(s.SubjectName) }))
    .filter(s => s.SubjectCode)
    .filter((s, i, a) => a.findIndex(x => x.SubjectCode === s.SubjectCode) === i)
    .sort((a, b) => a.SubjectCode.localeCompare(b.SubjectCode, 'th', { numeric: true }));

  const reportStudents = students.map(s => ({
    studentId: s['เลขประจำตัวนักเรียน'],
    studentNo: s['เลขที่'],
    displayName: formatStudentName_(s)
  }));

  if (f.subjectCode) homework = homework.filter(h => (h.SubjectCode || h.SubjectName) === f.subjectCode);
  if (f.status) homework = homework.filter(h => h.Status === f.status);
  const targetStudentId = cleanStr_(f.studentId);
  const targetStudents = targetStudentId
    ? students.filter(s => s['เลขประจำตัวนักเรียน'] === targetStudentId)
    : students;

  const subs = getValidSubmissions_(ss);
  const subByHwStu = {};
  subs.forEach(s => { subByHwStu[s.HomeworkID + '|' + s.StudentID] = s.SubmissionStatus; });
  const nowStr = formatDateTimeISO_(new Date());

  let title = '';
  let columns = [];
  let rows = [];

  if (reportType === 'subject') {
    title = 'รายงานการบ้านรายวิชา (แยกรายการงานและผู้ยังไม่ส่ง)';
    columns = ['รหัสวิชา', 'ชื่อวิชา', 'หัวข้องาน / การบ้าน', 'ประเภท', 'กำหนดส่ง', 'ยังไม่ส่ง (คน)', 'รายชื่อนักเรียนที่ยังไม่ส่ง'];
    const sortedHw = homework.slice().sort((a, b) =>
      String(a.SubjectCode || a.SubjectName).localeCompare(String(b.SubjectCode || b.SubjectName), 'th', { numeric: true }) ||
      String(b.HomeworkDate).localeCompare(String(a.HomeworkDate)) ||
      Number(a.PeriodNo) - Number(b.PeriodNo)
    );
    rows = sortedHw.map(h => {
      if (h.AssignType === 'NO_HOMEWORK') {
        return [
          h.SubjectCode || '-', h.SubjectName || '-',
          h.Title || 'ไม่มีการบ้าน', 'ไม่มีการบ้าน', '-', 0, 'ไม่มีการบ้านในคาบนี้'
        ];
      }
      const assignLabel = h.AssignType === 'CLASSWORK' ? 'งานในชั้นเรียน' : 'การบ้าน';
      if (h.Status !== 'CONFIRMED') {
        return [
          h.SubjectCode || '-', h.SubjectName || '-',
          h.Title || '-', assignLabel, h.DueDate ? formatThaiShortDate_(h.DueDate) : '-',
          '-', 'รอครูผู้สอนยืนยันรายการ'
        ];
      }
      const missingNames = [];
      targetStudents.forEach(stu => {
        const sid = stu['เลขประจำตัวนักเรียน'];
        const st = subByHwStu[h.HomeworkID + '|' + sid] || 'PENDING';
        if (!['SUBMITTED', 'LATE', 'EXEMPTED'].includes(st)) {
          missingNames.push(cleanStr_(stu['ชื่อ']) || formatStudentName_(stu));
        }
      });
      return [
        h.SubjectCode || '-', h.SubjectName || '-',
        h.Title || '-', assignLabel, h.DueDate ? formatThaiShortDate_(h.DueDate) : '-',
        missingNames.length,
        missingNames.length ? missingNames.join(', ') : 'ส่งครบทุกคนแล้ว'
      ];
    });
  } else if (reportType === 'student_submissions') {
    title = 'รายงานการส่งงานรายบุคคล';
    columns = ['เลขที่', 'รหัสนักเรียน', 'ชื่อ–นามสกุล', 'ส่งแล้ว', 'ส่งล่าช้า', 'ยกเว้น', 'รอครูตรวจ', 'เลยกำหนดยังไม่ส่ง', 'รายการงานที่ยังไม่ส่ง / รอตรวจ'];
    const confirmedHw = homework
      .filter(h => h.Status === 'CONFIRMED' && (h.AssignType === 'HOMEWORK' || h.AssignType === 'CLASSWORK'))
      .sort((a, b) => String(a.HomeworkDate).localeCompare(String(b.HomeworkDate)) || Number(a.PeriodNo) - Number(b.PeriodNo));
    rows = targetStudents.map(stu => {
      const sid = stu['เลขประจำตัวนักเรียน'];
      let submitted = 0, late = 0, exempted = 0, pending = 0, overdue = 0;
      const missingTasks = [];
      confirmedHw.forEach(hw => {
        const st = subByHwStu[hw.HomeworkID + '|' + sid] || 'PENDING';
        if (st === 'SUBMITTED') submitted++;
        else if (st === 'LATE') late++;
        else if (st === 'EXEMPTED') exempted++;
        else {
          if (isHomeworkPastDue_(hw.DueDate, nowStr)) overdue++;
          else pending++;
          const label = f.subjectCode
            ? ((hw.Title || '-') + (hw.HomeworkDate ? ' (' + formatThaiShortDate_(hw.HomeworkDate) + ')' : ''))
            : ('[' + (hw.SubjectName || hw.SubjectCode || '-') + '] ' + (hw.Title || '-'));
          missingTasks.push(label);
        }
      });
      return [
        stu['เลขที่'], sid, formatStudentName_(stu), submitted, late, exempted, pending, overdue,
        missingTasks.length ? missingTasks.join(', ') : 'ส่งครบแล้ว'
      ];
    });
  } else if (reportType === 'notifications') {
    title = 'รายงานการแจ้งเตือน Telegram';
    columns = ['เวลาส่ง', 'ประเภท', 'ช่องทางรับแจ้งเตือน', 'รหัสนักเรียน', 'รหัสการบ้าน', 'สถานะ', 'Message ID / หมายเหตุ'];
    rows = getValidNotifications_(ss).slice().reverse().map(n => [
      n.SentAt, n.NotificationType, n.ParentID, n.StudentID, n.HomeworkID, n.SendStatus, n.TelegramMessageID
    ]);
  } else if (reportType === 'bcg_impact') {
    title = 'รายงานสถิติผลสัมฤทธิ์การส่งงานและตัวชี้วัด BCG (โครงงานวิทยาศาสตร์พลังสิบ)';
    columns = ['หมวดตัวชี้วัด', 'รายการตัวชี้วัดเชิงประจักษ์', 'ค่าที่วัดได้จริง', 'หน่วย', 'ความสอดคล้องตามเกณฑ์โครงงาน'];

    const confirmedAssign = homework.filter(h => h.Status === 'CONFIRMED' && (h.AssignType === 'HOMEWORK' || h.AssignType === 'CLASSWORK'));
    const totalExpected = confirmedAssign.length * students.length;
    let submittedOnTime = 0, submittedLate = 0, exempted = 0, pendingOrMissing = 0;

    confirmedAssign.forEach(hw => {
      students.forEach(stu => {
        const st = subByHwStu[hw.HomeworkID + '|' + stu['เลขประจำตัวนักเรียน']] || 'PENDING';
        if (st === 'SUBMITTED') submittedOnTime++;
        else if (st === 'LATE') submittedLate++;
        else if (st === 'EXEMPTED') exempted++;
        else pendingOrMissing++;
      });
    });

    const completedTotal = submittedOnTime + submittedLate + exempted;
    const completionPct = totalExpected > 0 ? ((completedTotal / totalExpected) * 100).toFixed(2) : '0.00';
    const onTimePct = totalExpected > 0 ? ((submittedOnTime / totalExpected) * 100).toFixed(2) : '0.00';

    const sentNotifs = getValidNotifications_(ss).filter(n => n.SendStatus === 'SENT').length;
    // คำนวณกระดาษ A4 ที่ประหยัดได้: (1 แผ่น/รายการบันทึกการบ้านแทนสมุด/ใบประกาศ + 1 แผ่น/งานที่ตรวจส่งแทนใบรายชื่อ + บัตร QR ใช้ซ้ำ 1 ใบ/คน)
    const paperSavedSheets = homework.length + confirmedAssign.length + students.length;
    // ค่ามาตรฐานการปล่อยก๊าซเรือนกระจกของกระดาษ A4 ประมาณ 4.5 กรัม CO2e ต่อแผ่น
    const co2SavedGrams = (paperSavedSheets * 4.5).toFixed(1);

    rows = [
      ['1. กลุ่มทดลองและภาระงาน', 'จำนวนนักเรียนกลุ่มทดลองที่ใช้งานจริง', students.length, 'คน', 'ความสมบูรณ์ของการทดลองใช้ (ข้อ 4)'],
      ['1. กลุ่มทดลองและภาระงาน', 'จำนวนคาบเรียนที่บันทึกการบ้านทั้งหมด', homework.length, 'รายการ', 'ระบบติดตามรายคาบ (ข้อ 4)'],
      ['1. กลุ่มทดลองและภาระงาน', 'จำนวนชิ้นงานที่ครูผู้สอนยืนยันแล้ว', confirmedAssign.length, 'ชิ้นงาน', 'กระบวนการตรวจสอบ 2 ขั้นตอน (ข้อ 3)'],
      ['2. ผลสัมฤทธิ์การส่งงาน', 'จำนวนการส่งงานตรงเวลา (SUBMITTED)', submittedOnTime, 'ครั้ง (' + onTimePct + '%)', 'ผลกระทบต่อวินัยผู้เรียน (ข้อ 5)'],
      ['2. ผลสัมฤทธิ์การส่งงาน', 'จำนวนการส่งงานรวม (ตรงเวลา + ล่าช้า + ยกเว้น)', completedTotal, 'ครั้ง (' + completionPct + '%)', 'ลดปัญหาการค้างส่งงาน (ข้อ 1, 5)'],
      ['2. ผลสัมฤทธิ์การส่งงาน', 'รายการที่อยู่ระหว่างรอตรวจ / ยังไม่ส่ง', pendingOrMissing, 'รายการ', 'ติดตามผลแบบเรียลไทม์ (ข้อ 4)'],
      ['3. ประสิทธิภาพการสื่อสาร', 'จำนวนครั้งที่แจ้งเตือนกลุ่มผู้ปกครอง Telegram สำเร็จ', sentNotifs, 'ครั้ง', 'การมีส่วนร่วมของผู้ปกครอง (ข้อ 1, 5)'],
      ['4. ตัวชี้วัด BCG (Green)', 'จำนวนกระดาษ A4 ที่ลดการใช้ได้ (Paperless)', paperSavedSheets, 'แผ่น', 'Green Economy ลดขยะกระดาษ (ข้อ 2)'],
      ['4. ตัวชี้วัด BCG (Green)', 'ปริมาณคาร์บอนฟุตพรินต์ที่ลดได้โดยประมาณ (4.5 g/แผ่น)', co2SavedGrams, 'กรัม CO2e', 'Green Economy ลดโลกร้อน (ข้อ 2)'],
      ['4. ตัวชี้วัด BCG (Circular)', 'บัตร QR Code ประจำตัวนักเรียนแบบใช้ซ้ำตลอดภาคเรียน', students.length, 'ใบ (ใช้ซ้ำ 100%)', 'Circular Economy & PDPA Safe (ข้อ 2, 3)'],
      ['4. ตัวชี้วัด BCG (Circular)', 'ต้นทุนค่าเช่าเซิร์ฟเวอร์และฐานข้อมูลรายเดือน', '0', 'บาท (Zero-Cost)', 'ต่อยอดขยายผลได้ทุกโรงเรียน (ข้อ 2, 5)']
    ];
  } else {
    throw new Error('ประเภทรายงานไม่ถูกต้อง');
  }

  return {
    reportType: reportType,
    title: title,
    meta: {
      schoolName: settings.SchoolName || APP.DEFAULT_SCHOOL,
      classRoom: cls,
      academicYear: year,
      semester: sem,
      generatedAt: formatDateTimeISO_(new Date())
    },
    columns: columns,
    rows: rows,
    calculationCount: homework.length,
    filterOptions: { subjects: reportSubjects, students: reportStudents }
  };
}

// ============================================================================
// 8. INTERNAL HELPERS & DATA ACCESS
// ============================================================================

function getSettings_() {
  const sheet = getSpreadsheet_().getSheetByName(APP.SHEETS.SETTINGS);
  const values = sheet.getDataRange().getDisplayValues();
  const result = {};
  for (let i = 1; i < values.length; i++) {
    if (values[i][0]) result[String(values[i][0])] = values[i][1];
  }
  return result;
}

function filterPublicSettings_(settings, role) {
  const safe = {
    SchoolName: settings.SchoolName || APP.DEFAULT_SCHOOL,
    SchoolEnglishName: settings.SchoolEnglishName || 'Kaeng Khoi School',
    SchoolMotto: settings.SchoolMotto || 'มองกว้าง คิดไกล ใฝ่ดี',
    SchoolFooterInfo: settings.SchoolFooterInfo || 'โรงเรียนแก่งคอย อำเภอแก่งคอย จังหวัดสระบุรี',
    GradeLevel: settings.GradeLevel || APP.DEFAULT_GRADE,
    ClassRoom: settings.ClassRoom || APP.DEFAULT_CLASS,
    AcademicYear: settings.AcademicYear || APP.DEFAULT_YEAR,
    Semester: settings.Semester || APP.DEFAULT_SEMESTER,
    AdvisorNames: settings.AdvisorNames || ''
  };
  if (role === 'ADVISOR' || role === 'ADMIN') {
    APP.ADVISOR_SETTING_KEYS.forEach(k => {
      if (settings[k] !== undefined) safe[k] = settings[k];
    });
  }
  return safe;
}

function getTodaySchedule_(year, sem, classRoom) {
  const ss = getSpreadsheet_();
  const rows = getValidSchedule_(ss, year, sem, classRoom);
  const today = getThaiDayName_(new Date());
  return rows.filter(r => String(r.DayOfWeek) === today)
    .sort((a, b) => Number(a.PeriodNo) - Number(b.PeriodNo));
}

function getValidStudents_(ss, classRoomFilter, includeInactive) {
  const rows = rowsAsObjects_(ss.getSheetByName(APP.SHEETS.STUDENTS));
  return rows.filter(r => {
    if (!r['เลขประจำตัวนักเรียน'] && !r['ชื่อ']) return false;
    if (classRoomFilter && r['ชั้นห้อง'] && r['ชั้นห้อง'] !== classRoomFilter) return false;
    if (!includeInactive && r.StudentStatus === 'INACTIVE') return false;
    return true;
  });
}

function getValidSchedule_(ss, year, sem, classRoom) {
  const rows = rowsAsObjects_(ss.getSheetByName(APP.SHEETS.SCHEDULE));
  return rows.filter(r => {
    if (!r.DayOfWeek || r.PeriodNo === '') return false;
    if (year && r.AcademicYear && String(r.AcademicYear) !== String(year)) return false;
    if (sem && r.Semester && String(r.Semester) !== String(sem)) return false;
    if (classRoom && r.ClassRoom && r.ClassRoom !== classRoom) return false;
    return true;
  });
}

function getValidTeachers_(ss) {
  return rowsAsObjects_(ss.getSheetByName(APP.SHEETS.TEACHERS))
    .map(r => ({
      _rowIndex: r._rowIndex,
      teacherId: cleanStr_(r.teacherId || r.TeacherID),
      password: String(r.password || ''),
      Name: cleanStr_(r.Name || r['ชื่อที่แสดง'] || [r['คำนำหน้า'], r['ชื่อ'], r['นามสกุล']].filter(Boolean).join(' ')),
      role: cleanStr_(r.role || r.Role || 'ครูผู้สอน'),
      status: cleanStr_(r.status || r.Status || 'ACTIVE').toUpperCase(),
      group: cleanStr_(r.group || ''),
      Email: cleanStr_(r.Email || '').toLowerCase()
    }))
    .filter(r => Boolean(r.teacherId || r.Name || r.Email));
}

function resolveTeacherRoleFlags_(roleText) {
  const raw = cleanStr_(roleText);
  const upper = raw.toUpperCase();
  if (raw === 'ผู้ดูแลระบบ' || upper === 'ADMIN') {
    return { systemRole: 'ADMIN', canVerifySubmissions: true };
  }
  if (raw === 'ครูประจำชั้นและผู้สอน' || upper === 'ADVISOR_TEACHER') {
    return { systemRole: 'ADVISOR', canVerifySubmissions: true };
  }
  if (raw === 'ครูประจำชั้น' || upper === 'ADVISOR') {
    return { systemRole: 'ADVISOR', canVerifySubmissions: false };
  }
  return { systemRole: 'TEACHER', canVerifySubmissions: true };
}

function hashPasswordForSheet_(plain) {
  const salt = generateRandomToken_(12);
  return 'sha256:' + salt + ':' + hashSecret_(plain, salt);
}

function verifySheetPassword_(input, stored) {
  const s = String(stored || '');
  if (!s) return false;
  if (s.indexOf('sha256:') === 0) {
    const parts = s.split(':');
    if (parts.length !== 3) return false;
    return verifySecret_(input, parts[1], parts[2]);
  }
  return String(input) === s;
}

function ensureClassScheduleTeacherIdCol_(sheet) {
  if (!sheet) return;
  const lastCol = sheet.getLastColumn();
  if (lastCol < 13) {
    sheet.getRange(1, 13).setValue('TeacherID');
  }
}

function parseIdList_(raw) {
  return String(raw == null ? '' : raw)
    .split(/[,/;]+/)
    .map(x => cleanStr_(x))
    .filter(Boolean);
}

function teacherIdInList_(idListStr, targetTeacherId) {
  if (!targetTeacherId) return false;
  return parseIdList_(idListStr).includes(cleanStr_(targetTeacherId));
}

function formatTeacherNames_(teacherMap, idListStr) {
  const ids = parseIdList_(idListStr);
  if (!ids.length) return '-';
  return ids.map(id => teacherMap[id] || id).join(', ');
}

function resolveTeacherIdFromName_(teachers, teacherName) {
  if (!teacherName) return '';
  const matched = (teachers || []).filter(t => teacherMatchesScheduleName_(t.Name, teacherName));
  return matched.map(t => t.teacherId).join(',');
}

function getValidSubjects_(ss, year, sem, classRoom) {
  // รวม ClassSchedule + Subjects เป็นแหล่งข้อมูลเดียวจาก ClassSchedule (รองรับครูมากกว่า 1 คนต่อวิชา)
  const teachers = getValidTeachers_(ss);
  const schRows = getValidSchedule_(ss, year, sem, classRoom);
  const byKey = {};
  const out = [];

  schRows.forEach(r => {
    if (isNonHomeworkScheduleSlot_(r)) return;
    const code = cleanStr_(r.SubjectCode);
    const name = cleanStr_(r.SubjectName);
    if (!code && !name) return;
    const tidStr = cleanStr_(r.TeacherID) || resolveTeacherIdFromName_(teachers, r.TeacherName);
    const tidList = parseIdList_(tidStr);
    const targets = tidList.length ? tidList : [''];

    targets.forEach(tid => {
      const key = (code || name) + '|' + (tid || r.TeacherName || '');
      if (byKey[key]) return;
      byKey[key] = true;
      out.push({
        _rowIndex: r._rowIndex,
        SubjectID: 'SCH-' + r._rowIndex + (tid ? '-' + tid : ''),
        SubjectCode: code || name,
        SubjectName: name || code,
        TeacherID: tid,
        TeacherName: r.TeacherName || '',
        ClassRoom: r.ClassRoom || classRoom,
        AcademicYear: r.AcademicYear || year,
        Semester: r.Semester || sem,
        Status: 'ACTIVE',
        Source: 'ClassSchedule'
      });
    });
  });

  const legacySheet = ss.getSheetByName(APP.SHEETS.SUBJECTS);
  if (legacySheet && legacySheet.getLastRow() >= 2) {
    rowsAsObjects_(legacySheet).forEach(r => {
      if (!r.SubjectID && !r.SubjectCode) return;
      if (year && r.AcademicYear && String(r.AcademicYear) !== String(year)) return;
      if (sem && r.Semester && String(r.Semester) !== String(sem)) return;
      if (classRoom && r.ClassRoom && r.ClassRoom !== classRoom) return;
      if (r.Status === 'INACTIVE') return;
      const key = (r.SubjectCode || r.SubjectName) + '|' + (r.TeacherID || '');
      if (byKey[key]) return;
      byKey[key] = true;
      out.push(r);
    });
  }

  return out;
}

function getValidHomework_(ss, year, sem, classRoom) {
  return rowsAsObjects_(ss.getSheetByName(APP.SHEETS.HOMEWORK)).filter(r => {
    if (!r.HomeworkID) return false;
    if (year && r.AcademicYear && String(r.AcademicYear) !== String(year)) return false;
    if (sem && r.Semester && String(r.Semester) !== String(sem)) return false;
    if (classRoom && r.ClassRoom && r.ClassRoom !== classRoom) return false;
    return true;
  });
}

function getValidSubmissions_(ss) {
  return rowsAsObjects_(ss.getSheetByName(APP.SHEETS.SUBMISSIONS)).filter(r => Boolean(r.SubmissionID));
}

function getValidNotifications_(ss) {
  return rowsAsObjects_(ss.getSheetByName(APP.SHEETS.NOTIFICATIONS)).filter(r => Boolean(r.NotificationID));
}

function findStudentById_(ss, studentId) {
  const id = cleanStr_(studentId);
  if (!id) return null;
  return getValidStudents_(ss, '', true).find(s => s['เลขประจำตัวนักเรียน'] === id) || null;
}

function findTeacherByEmailOrId_(ss, emailOrId) {
  const key = cleanStr_(emailOrId).toLowerCase();
  if (!key) return null;
  return getValidTeachers_(ss).find(t =>
    String(t.teacherId || '').toLowerCase() === key ||
    String(t.Email || '').toLowerCase() === key
  ) || null;
}

function isNonHomeworkScheduleSlot_(r) {
  if (!r) return true;
  const act = cleanStr_(r.ActivityType).toUpperCase();
  const code = cleanStr_(r.SubjectCode);
  const name = cleanStr_(r.SubjectName);
  const teacher = cleanStr_(r.TeacherName);
  const teacherId = cleanStr_(r.TeacherID);
  if (!code && !name && !act) return true;
  if (act === 'BREAK' || act === 'พัก') return true;
  const hay = (name + ' ' + act).replace(/\s+/g, ' ').trim();
  const nonHwKeywords = [
    'พักกลางวัน', 'พักเที่ยง', 'พักเบรก',
    'อบรมคุณธรรม', 'ระบบดูแลช่วยเหลือ',
    'กิจกรรมหน้าเสาธง', 'กิจกรรมบังคับ',
    'กิจกรรมชุมนุม', 'กิจกรรมสาธารณะ', 'สาธารณะฯ 5 ส'
  ];
  if (hay === 'พัก' || nonHwKeywords.some(kw => hay.indexOf(kw) !== -1)) {
    return true;
  }
  // เฉพาะคาบ ACTIVITY หรือกิจกรรมที่ไม่มีรหัสวิชาและไม่มีครูผู้สอนเท่านั้น (กันกรณีบันทึกวิชาปกติเป็น ACTIVITY)
  if (!code && !teacher && !teacherId && (act === 'ACTIVITY' || name.indexOf('กิจกรรม') === 0)) {
    return true;
  }
  return false;
}

function extractScheduleSubjects_(scheduleRows) {
  const seen = new Set();
  const out = [];
  (scheduleRows || []).forEach(r => {
    if (isNonHomeworkScheduleSlot_(r)) return;
    const code = cleanStr_(r.SubjectCode);
    const name = cleanStr_(r.SubjectName);
    const teacherName = cleanStr_(r.TeacherName);
    if (!code && !name) return;
    const key = code + '|' + name + '|' + teacherName;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ SubjectCode: code, SubjectName: name, TeacherName: teacherName });
  });
  return out;
}

function normalizePersonFirstName_(raw) {
  let s = cleanStr_(raw);
  if (!s) return '';
  const prefixes = ['ว่าที่ร้อยตรี', 'นางสาว', 'นาง', 'นาย', 'ดร.', 'ผศ.', 'รศ.', 'ศ.', 'ครู', 'Mrs.', 'Mr.', 'Ms.'];
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < prefixes.length; i++) {
      const p = prefixes[i];
      if (s.toLowerCase().indexOf(p.toLowerCase()) === 0) {
        s = s.slice(p.length).trim();
        changed = true;
      }
    }
  }
  return (s.split(/\s+/)[0] || '').toLowerCase();
}

function teacherMatchesScheduleName_(teacherFullName, scheduleTeacherName) {
  const full = cleanStr_(teacherFullName).toLowerCase();
  const sch = cleanStr_(scheduleTeacherName).toLowerCase();
  if (!full || !sch) return false;
  if (full === sch) return true;
  const f1 = normalizePersonFirstName_(teacherFullName);
  if (!f1) return false;
  // รองรับชื่อครูหลายคนในช่องเดียวกัน คั่นด้วย , / & + ขึ้นบรรทัดใหม่ "และ" หรือเว้นวรรคหน้า "ครู"
  const parts = String(scheduleTeacherName)
    .split(/\r?\n|[,/+&]|\s+และ\s+|\s+(?=ครู)/)
    .map(x => x.trim())
    .filter(Boolean);
  return parts.some(p => {
    if (p.toLowerCase() === full) return true;
    const f2 = normalizePersonFirstName_(p);
    return Boolean(f2 && f1 === f2);
  });
}

function isTeacherAssignedToHomework_(teacherId, teacherName, hw, scheduleRows, mySubjects) {
  if (!teacherId) return false;
  if (teacherIdInList_(hw.TeacherID, teacherId)) return true;

  const slot = (scheduleRows || []).find(r =>
    String(r.DayOfWeek) === String(hw.DayOfWeek) &&
    String(r.PeriodNo) === String(hw.PeriodNo)
  );
  if (slot) {
    if (teacherIdInList_(slot.TeacherID, teacherId)) return true;
    if (teacherName && teacherMatchesScheduleName_(teacherName, slot.TeacherName)) return true;
  }

  return (mySubjects || []).some(s =>
    (hw.SubjectCode && s.SubjectCode === hw.SubjectCode) ||
    (hw.SubjectName && s.SubjectName === hw.SubjectName)
  );
}

function resolveTeacherIdForSubject_(ss, subjectCode, subjectName, teacherName, classRoom, year, sem) {
  if (teacherName) {
    const tids = resolveTeacherIdFromName_(getValidTeachers_(ss), teacherName);
    if (tids) return tids;
  }

  const subjects = getValidSubjects_(ss, year, sem, classRoom);
  const matching = subjects.filter(s =>
    s.TeacherID && ((subjectCode && s.SubjectCode === subjectCode) || (subjectName && s.SubjectName === subjectName))
  );
  const uniqueIds = Array.from(new Set(matching.map(s => s.TeacherID)));
  return uniqueIds.join(',');
}

function assertTeacherOwnsHomework_(ss, user, hw, settings) {
  const year = String(settings.AcademicYear || APP.DEFAULT_YEAR);
  const sem = String(settings.Semester || APP.DEFAULT_SEMESTER);
  const teachers = getValidTeachers_(ss);
  const tObj = teachers.find(t => t.teacherId === user.teacherId);
  const tName = tObj ? tObj.Name : (user.displayName || '');
  const scheduleRows = getValidSchedule_(ss, year, sem, hw.ClassRoom);
  const mySubjects = getValidSubjects_(ss, year, sem, hw.ClassRoom).filter(s => teacherIdInList_(s.TeacherID, user.teacherId));

  if (!isTeacherAssignedToHomework_(user.teacherId, tName, hw, scheduleRows, mySubjects)) {
    throw new Error('ไม่มีสิทธิ์จัดการรายการการบ้านของรายวิชานี้ (ไม่ใช่ครูผู้สอนที่รับผิดชอบ)');
  }
}

function initializePendingSubmissions_(ss, homeworkId, classRoom) {
  const students = getValidStudents_(ss, classRoom, false).filter(s => s.StudentStatus !== 'INACTIVE');
  const existing = getValidSubmissions_(ss).filter(s => s.HomeworkID === homeworkId);
  const existingIds = new Set(existing.map(s => s.StudentID));
  const subSheet = ss.getSheetByName(APP.SHEETS.SUBMISSIONS);
  const toInsert = [];

  students.forEach(s => {
    const sid = s['เลขประจำตัวนักเรียน'];
    if (!existingIds.has(sid)) {
      toInsert.push(['SUB-' + generateRandomToken_(8), homeworkId, sid, 'PENDING', '', '', '', 'รอครูตรวจสอบ']);
    }
  });

  if (toInsert.length) {
    const startRow = Math.max(2, subSheet.getLastRow() + 1);
    subSheet.getRange(startRow, 3, toInsert.length, 1).setNumberFormat('@');
    subSheet.getRange(startRow, 1, toInsert.length, 8).setValues(toInsert);
    for (let i = 0; i < toInsert.length; i++) {
      subSheet.getRange(startRow + i, 3).setNumberFormat('@').setValue(toInsert[i][2]);
    }
  }
}

function rowsAsObjects_(sheet) {
  if (!sheet || sheet.getLastRow() < 2) return [];
  const values = sheet.getDataRange().getDisplayValues();
  const headers = values[0].map(String);
  const out = [];
  for (let r = 1; r < values.length; r++) {
    const row = values[r];
    if (!row.some(v => v !== '')) continue;
    const obj = { _rowIndex: r + 1 };
    headers.forEach((key, i) => {
      obj[key] = row[i] || '';
    });
    out.push(obj);
  }
  return out;
}

function countDataRows_(sheet) {
  return sheet ? Math.max(0, sheet.getLastRow() - 1) : 0;
}

function getSpreadsheet_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('SPREADSHEET_ID');
  if (id) {
    return SpreadsheetApp.openById(id);
  }

  // 1) กรณีผูกสคริปต์ไว้กับ Google Sheet (Extensions > Apps Script) ใช้ไฟล์ปัจจุบันอัตโนมัติ
  try {
    const active = SpreadsheetApp.getActiveSpreadsheet();
    if (active) {
      return active;
    }
  } catch (e) {
    // ข้ามไปสร้างใหม่หากเป็น Standalone Script
  }

  // 2) กรณีเป็น Standalone Script และยังไม่เคยมีชีต ให้สร้างฐานข้อมูลให้อัตโนมัติ
  const created = SpreadsheetApp.create(APP.TITLE + ' - ' + APP.DEFAULT_CLASS + ' Database');
  props.setProperty('SPREADSHEET_ID', created.getId());
  ensureRequiredSheets_(created);
  return created;
}

function ensureRequiredSheets_(ss) {
  const headersMap = {
    Settings: ['SettingKey', 'SettingValue', 'Description', 'EditableBy'],
    Students: ['ชั้นห้อง', 'เลขที่', 'เลขประจำตัวนักเรียน', 'คำนำหน้าชื่อ', 'ชื่อ', 'นามสกุล', 'StudentStatus'],
    ClassSchedule: ['AcademicYear', 'Semester', 'ClassRoom', 'DayOfWeek', 'PeriodNo', 'StartTime', 'EndTime', 'SubjectCode', 'SubjectName', 'TeacherName', 'ActivityType', 'Verified', 'TeacherID'],
    Teachers: ['teacherId', 'password', 'Name', 'role', 'status', 'group'],
    Homework: ['HomeworkID', 'ClassRoom', 'AcademicYear', 'Semester', 'HomeworkDate', 'DayOfWeek', 'PeriodNo', 'SubjectCode', 'SubjectName', 'TeacherID', 'CreatedBy', 'Title', 'Description', 'DueDate', 'AssignType', 'QRToken', 'Status', 'VerifiedBy', 'VerifiedAt'],
    SubmissionStatus: ['SubmissionID', 'HomeworkID', 'StudentID', 'SubmissionStatus', 'SubmittedAt', 'VerifiedBy', 'VerifiedAt', 'Remark'],
    NotificationLog: ['NotificationID', 'ParentID', 'StudentID', 'HomeworkID', 'NotificationType', 'Message', 'SentAt', 'SendStatus', 'TelegramMessageID', 'IdempotencyKey'],
    AuditLog: ['LogID', 'UserID', 'Action', 'TableName', 'RecordID', 'OldValue', 'NewValue', 'Timestamp', 'IPAddress', 'UserAgent']
  };

  Object.values(APP.SHEETS).forEach(name => {
    if (name === APP.SHEETS.SUBJECTS) return; // รวม ClassSchedule กับ Subjects เป็นชีตเดียวกัน (ClassSchedule)
    if (!ss.getSheetByName(name)) {
      const sheet = ss.insertSheet(name);
      sheet.appendRow(headersMap[name]);
    }
  });
  ensureAuditLogMetaCols_(ss.getSheetByName(APP.SHEETS.AUDIT));

  // เติมค่าตั้งต้นในชีต Settings หากยังว่างอยู่ (รองรับกรณีสร้างไฟล์ใหม่อัตโนมัติ)
  const settingsSheet = ss.getSheetByName(APP.SHEETS.SETTINGS);
  if (settingsSheet && settingsSheet.getLastRow() < 2) {
    const defaults = [
      ['SchoolName', APP.DEFAULT_SCHOOL, 'ชื่อสถานศึกษา', 'ADVISOR'],
      ['ClassRoom', APP.DEFAULT_CLASS, 'ห้องเรียนที่ทดลองใช้', 'ADVISOR'],
      ['AcademicYear', APP.DEFAULT_YEAR, 'ปีการศึกษา', 'ADVISOR'],
      ['Semester', APP.DEFAULT_SEMESTER, 'ภาคเรียน', 'ADVISOR'],
      ['DailySummaryEnabled', 'TRUE', 'เปิด/ปิดสรุปประจำวัน', 'ADVISOR'],
      ['DailySummaryTime', '18:00', 'เวลาแจ้งสรุปประจำวัน', 'ADVISOR'],
      ['TelegramNotifyMode', 'GROUP', 'รูปแบบแจ้งเตือน (GROUP เท่านั้น)', 'ADVISOR'],
      ['TelegramGroupChatID', '', 'Chat ID กลุ่ม Telegram ผู้ปกครอง', 'ADVISOR'],
      ['GroupPrivacyMode', 'SUMMARY_ONLY', 'ความเป็นส่วนตัวกลุ่ม (SUMMARY_ONLY/STUDENT_NO_ONLY)', 'ADVISOR'],
      ['NewHomeworkAlert', 'TRUE', 'แจ้งเมื่อมีการบ้านใหม่', 'ADVISOR'],
      ['SubmissionStatusAlert', 'TRUE', 'แจ้งสถานะหลังครูยืนยัน', 'ADVISOR'],
      ['LateHomeworkAlert', 'TRUE', 'แจ้งเตือนงานค้างหลังพ้นกำหนด', 'ADVISOR'],
      ['TelegramBotToken', 'เก็บใน Script Properties เท่านั้น', 'ห้ามเก็บ Token จริงในชีตนี้', 'ADMIN_ONLY']
    ];
    settingsSheet.getRange(2, 1, defaults.length, 4).setValues(defaults);
  }
}

function getCurrentUser_() {
  return resolveUserContext_(null);
}

function getEmailList_(key) {
  return (PropertiesService.getScriptProperties().getProperty(key) || '')
    .split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
}

function ensureAuditLogMetaCols_(sheet) {
  if (!sheet || sheet.getLastRow() < 1 || sheet.getLastColumn() < 1) return;
  const lastCol = sheet.getLastColumn();
  const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => cleanStr_(h));
  let nextCol = lastCol + 1;
  if (!headers.includes('IPAddress')) {
    sheet.getRange(1, nextCol).setValue('IPAddress');
    nextCol++;
  }
  if (!headers.includes('UserAgent')) {
    sheet.getRange(1, nextCol).setValue('UserAgent');
  }
}

function getHeaderValueCaseInsensitive_(headers, targetKey) {
  if (!headers || typeof headers !== 'object') return '';
  const target = String(targetKey || '').toLowerCase();
  const keys = Object.keys(headers);
  for (let i = 0; i < keys.length; i++) {
    if (String(keys[i]).toLowerCase() === target) {
      const v = headers[keys[i]];
      return Array.isArray(v) ? String(v[0] || '') : String(v == null ? '' : v);
    }
  }
  return '';
}

function normalizeClientIp_(raw) {
  const s = cleanStr_(raw);
  if (!s) return '';
  const first = s.split(',')[0].trim();
  if (!first || first.length > 64) return '';
  // กรณี IPv4:port ให้ตัดพอร์ตออก
  const ipv4Port = first.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/);
  return ipv4Port ? ipv4Port[1] : first;
}

/**
 * ดึง IP Address และ User-Agent จาก request headers (รองรับ Proxy/Cloudflare ถ้ามีส่งเข้ามา),
 * ข้อมูล clientMeta จากเบราว์เซอร์ (navigator.userAgent / public IP), หรือ session ที่เก็บไว้
 * หมายเหตุ: ใน Google Apps Script Web App ไม่เปิดเผย HTTP headers ของผู้เรียกโดยตรง
 */
function extractClientMeta_(clientMeta, sessionToken, headers) {
  const headerIp = headers ? (
    normalizeClientIp_(getHeaderValueCaseInsensitive_(headers, 'CF-Connecting-IP')) ||
    normalizeClientIp_(getHeaderValueCaseInsensitive_(headers, 'True-Client-IP')) ||
    normalizeClientIp_(getHeaderValueCaseInsensitive_(headers, 'X-Forwarded-For')) ||
    normalizeClientIp_(getHeaderValueCaseInsensitive_(headers, 'X-Real-IP')) ||
    normalizeClientIp_(getHeaderValueCaseInsensitive_(headers, 'REMOTE_ADDR'))
  ) : '';
  const headerUa = headers ? cleanStr_(getHeaderValueCaseInsensitive_(headers, 'User-Agent')).slice(0, 300) : '';

  const cm = clientMeta && typeof clientMeta === 'object' ? clientMeta : {};
  const ctx = CURRENT_LOG_CONTEXT_ && typeof CURRENT_LOG_CONTEXT_ === 'object' ? CURRENT_LOG_CONTEXT_ : {};

  let ip = headerIp || normalizeClientIp_(cm.ip) || normalizeClientIp_(ctx.ip);
  let userAgent = headerUa || cleanStr_(cm.userAgent).slice(0, 300) || cleanStr_(ctx.userAgent).slice(0, 300);

  if ((!ip || !userAgent) && sessionToken) {
    try {
      const raw = CacheService.getScriptCache().get('SESSION_' + sessionToken);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed) {
          if (!ip && parsed.clientIp) ip = normalizeClientIp_(parsed.clientIp);
          if (!userAgent && parsed.userAgent) userAgent = cleanStr_(parsed.userAgent).slice(0, 300);
        }
      }
    } catch (e) {
      safeLogError_('extractClientMeta_.session', e);
    }
  }

  return { ip: ip || '', userAgent: userAgent || '' };
}

function setCurrentLogContext_(clientMeta, sessionToken, headers) {
  try {
    const prev = CURRENT_LOG_CONTEXT_ || {};
    const meta = extractClientMeta_(clientMeta, sessionToken, headers);
    CURRENT_LOG_CONTEXT_ = {
      sessionToken: sessionToken || prev.sessionToken || '',
      ip: meta.ip || prev.ip || '',
      userAgent: meta.userAgent || prev.userAgent || ''
    };
  } catch (e) {
    safeLogError_('setCurrentLogContext_', e);
  }
}

function sanitizeLogPayload_(val) {
  if (val == null || val === '') return '';
  const sensitiveKeyRe = /^(password|newpassword|confirmpassword|oldpassword|pin|pass|token|bottoken|secret|hash|salt|pinhash|pinsalt)$/i;
  function redactObj(input) {
    if (Array.isArray(input)) return input.map(redactObj);
    if (input && typeof input === 'object') {
      const out = {};
      Object.keys(input).forEach(k => {
        out[k] = sensitiveKeyRe.test(String(k).trim()) ? '[REDACTED]' : redactObj(input[k]);
      });
      return out;
    }
    return input;
  }

  let text = '';
  if (typeof val === 'object') {
    text = JSON.stringify(redactObj(val));
  } else {
    text = String(val);
    const trimmed = text.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        text = JSON.stringify(redactObj(JSON.parse(trimmed)));
      } catch (ignore) {}
    }
  }

  try {
    const token = getTelegramToken_();
    if (token) text = text.split(token).join('[REDACTED]');
  } catch (ignore) {}

  text = text.replace(/\b(password|newPassword|confirmPassword|oldPassword|pin|pinHash|pinSalt|botToken|secret|token)\s*([:=])\s*([^\s,;]+)/gi, '$1$2[REDACTED]');
  return cleanStr_(text).slice(0, 1000);
}

/**
 * ฟังก์ชัน helper recordActivityLog() สำหรับบันทึก Activity Log ลงชีต AuditLog
 * - รองรับการดึง IP (รวมถึง Proxy/Cloudflare headers หากถูกส่งเข้ามา) และ User-Agent
 * - ห่อด้วย try/catch เพื่อไม่ให้กระทบการทำงานหลักของระบบ และเรียกหลังบันทึกชีตหลักสำเร็จ
 * - กรองและปิดบังข้อมูลรหัสผ่าน / PIN / Token อัตโนมัติ (ห้ามบันทึกรหัสผ่านจริงลงใน Log)
 */
function recordActivityLog(opts) {
  try {
    const o = opts && typeof opts === 'object' ? opts : {};
    const ss = getSpreadsheet_();
    const sheet = ss.getSheetByName(APP.SHEETS.AUDIT);
    if (!sheet) return false;
    ensureAuditLogMetaCols_(sheet);

    const meta = extractClientMeta_(o.clientMeta, o.sessionToken, o.headers);
    const actor = cleanStr_(o.actorId) || Session.getActiveUser().getEmail() || 'SYSTEM';
    const action = cleanStr_(o.action) || 'ACTION';
    const tableName = cleanStr_(o.tableName || o.table) || '-';
    const recordId = cleanStr_(o.recordId) || '-';
    const oldVal = sanitizeLogPayload_(o.oldValue);
    const newVal = sanitizeLogPayload_(o.newValue);

    sheet.appendRow([
      Utilities.getUuid(),
      actor,
      action,
      tableName,
      recordId,
      oldVal,
      newVal,
      formatDateTimeISO_(new Date()),
      meta.ip || '',
      meta.userAgent || ''
    ]);
    return true;
  } catch (err) {
    safeLogError_('recordActivityLog', err);
    return false;
  }
}

function appendAudit_(action, table, recordId, oldValue, newValue) {
  return recordActivityLog({
    actorId: Session.getActiveUser().getEmail() || '',
    action: action,
    tableName: table,
    recordId: recordId,
    oldValue: oldValue,
    newValue: newValue
  });
}

function appendAuditAs_(actorId, action, table, recordId, oldValue, newValue) {
  return recordActivityLog({
    actorId: actorId,
    action: action,
    tableName: table,
    recordId: recordId,
    oldValue: oldValue,
    newValue: newValue
  });
}

// ============================================================================
// 9. SECURITY, CRYPTO, SESSIONS, QR TOKENS & FORMATTING
// ============================================================================

function withScriptLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    throw new Error('ระบบกำลังประมวลผลรายการอื่นอยู่ กรุณาลองใหม่อีกครั้ง');
  }
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function getTelegramToken_() {
  return PropertiesService.getScriptProperties().getProperty('TELEGRAM_BOT_TOKEN') || '';
}

function safeWebAppUrl_() {
  try {
    return ScriptApp.getService().getUrl() || '';
  } catch (e) {
    return '';
  }
}

function getCredentialStore_() {
  const raw = PropertiesService.getScriptProperties().getProperty('AUTH_CREDENTIALS_JSON');
  return raw ? JSON.parse(raw) : {};
}

function setAccountPinInternal_(role, refId, identifier, displayName, classRoom, pin, active) {
  const props = PropertiesService.getScriptProperties();
  const store = getCredentialStore_();
  const key = role + ':' + refId;
  const existing = store[key] || {};
  const salt = pin ? generateRandomToken_(12) : (existing.salt || generateRandomToken_(12));
  const hash = pin ? hashSecret_(pin, salt) : existing.hash;
  store[key] = {
    userId: key,
    role: role,
    refId: refId,
    identifier: identifier,
    displayName: displayName,
    classRoom: classRoom,
    salt: salt,
    hash: hash,
    active: Boolean(active)
  };
  props.setProperty('AUTH_CREDENTIALS_JSON', JSON.stringify(store));
}

function hashSecret_(secret, salt) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(salt) + ':' + String(secret), Utilities.Charset.UTF_8);
  return bytes.map(b => ('0' + ((b + 256) % 256).toString(16)).slice(-2)).join('');
}

function verifySecret_(secret, salt, expectedHash) {
  if (!expectedHash) return false;
  return hashSecret_(secret, salt) === expectedHash;
}

function createServerSession_(userObj) {
  const token = 'SES-' + generateRandomToken_(24);
  const sessionData = Object.assign({}, userObj, {
    authenticated: true,
    sessionToken: token,
    expiresAt: Date.now() + APP.SESSION_TTL_SEC * 1000
  });
  CacheService.getScriptCache().put('SESSION_' + token, JSON.stringify(sessionData), APP.SESSION_TTL_SEC);
  return sessionData;
}

function getServerSession_(token) {
  if (!token) return null;
  const raw = CacheService.getScriptCache().get('SESSION_' + token);
  if (!raw) return null;
  const parsed = JSON.parse(raw);
  if (!parsed || parsed.expiresAt < Date.now()) {
    CacheService.getScriptCache().remove('SESSION_' + token);
    return null;
  }
  return parsed;
}

function destroyServerSession_(token) {
  if (token) {
    CacheService.getScriptCache().remove('SESSION_' + token);
  }
}

function getStudentPassTokenStore_() {
  const raw = PropertiesService.getScriptProperties().getProperty('QR_STUDENT_TOKENS');
  return raw ? JSON.parse(raw) : {};
}

function ensureStudentPassTokens_(students, classRoom) {
  const props = PropertiesService.getScriptProperties();
  const store = getStudentPassTokenStore_();
  const byStudentId = {};
  Object.keys(store).forEach(tok => {
    if (store[tok] && store[tok].classRoom === classRoom) {
      byStudentId[store[tok].studentId] = tok;
    }
  });

  let changed = false;
  students.forEach(s => {
    const sid = s['เลขประจำตัวนักเรียน'];
    if (!byStudentId[sid]) {
      let tok = 'ST-' + generateRandomToken_(4) + '-' + generateRandomToken_(4);
      while (store[tok]) {
        tok = 'ST-' + generateRandomToken_(4) + '-' + generateRandomToken_(4);
      }
      store[tok] = { studentId: sid, classRoom: classRoom };
      byStudentId[sid] = tok;
      changed = true;
    }
  });

  if (changed) {
    props.setProperty('QR_STUDENT_TOKENS', JSON.stringify(store));
  }
  return byStudentId;
}

function generateRandomToken_(len) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  const seed = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  for (let i = 0; i < len; i++) {
    const idx = parseInt(seed.substr((i * 2) % (seed.length - 2), 2), 16) % chars.length;
    out += chars.charAt(idx);
  }
  return out;
}

function generateNumericCode_(len) {
  let out = '';
  for (let i = 0; i < len; i++) {
    out += String(Math.floor(Math.random() * 10));
  }
  return out;
}

function applyMessageTemplate_(tpl, vars) {
  let out = String(tpl || '');
  Object.keys(vars || {}).forEach(k => {
    out = out.split('{' + k + '}').join(String(vars[k] == null ? '' : vars[k]));
  });
  return out;
}

function isHomeworkPastDue_(dueDate, nowIso) {
  const due = cleanStr_(dueDate);
  if (!due) return false;
  const nowCmp = (nowIso || formatDateTimeISO_(new Date())).slice(0, 16);
  const dueCmp = due.length === 10 ? (due + ' 23:59') : due.replace('T', ' ').slice(0, 16);
  return dueCmp < nowCmp;
}

function getAuditLogsForAdvisor(sessionToken) {
  requireAdvisor_(sessionToken);
  const sheet = getSpreadsheet_().getSheetByName(APP.SHEETS.AUDIT);
  return rowsAsObjects_(sheet).filter(r => Boolean(r.LogID)).slice(-100).reverse();
}

function cleanStr_(v) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F]/g, '').trim();
}

function normalizePhone_(v) {
  return String(v == null ? '' : v).replace(/[^\d]/g, '');
}

function formatStudentName_(s) {
  return [s['คำนำหน้าชื่อ'], s['ชื่อ'], s['นามสกุล']].filter(Boolean).join(' ');
}

function formatDateISO_(date) {
  return Utilities.formatDate(date, APP.TIMEZONE, 'yyyy-MM-dd');
}

function formatDateTimeISO_(date) {
  return Utilities.formatDate(date, APP.TIMEZONE, 'yyyy-MM-dd HH:mm:ss');
}

function getThaiDayName_(date) {
  const days = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์'];
  const dayNum = Number(Utilities.formatDate(date, APP.TIMEZONE, 'u')) % 7; // 1=Mon..7=Sun -> 0=Sun
  return days[dayNum];
}

function getThaiDayNameFromIso_(isoDate) {
  const parts = String(isoDate).split('-');
  const d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12, 0, 0);
  return getThaiDayName_(d);
}

function sanitizeError_(err) {
  const token = getTelegramToken_();
  let msg = err && err.message ? err.message : String(err);
  if (token) msg = msg.split(token).join('[REDACTED]');
  return msg;
}

function safeLogError_(ctx, err) {
  Logger.log('[ERROR] ' + ctx + ': ' + sanitizeError_(err));
}

// ============================================================================
// 10. BUILT-IN GAS SMOKE SELF-TEST (รันจาก Apps Script Editor เท่านั้น)
// ============================================================================

function runGasSmokeTest() {
  const ss = getSpreadsheet_();
  ensureRequiredSheets_(ss);
  const settings = getSettings_();
  const students = getValidStudents_(ss, settings.ClassRoom || APP.DEFAULT_CLASS, true);
  const schedule = getValidSchedule_(ss, settings.AcademicYear || APP.DEFAULT_YEAR, settings.Semester || APP.DEFAULT_SEMESTER, settings.ClassRoom || APP.DEFAULT_CLASS);
  const summary = {
    spreadsheetName: ss.getName(),
    sheetsCount: ss.getSheets().length,
    schoolName: settings.SchoolName,
    classRoom: settings.ClassRoom,
    studentsCount: students.length,
    scheduleCount: schedule.length,
    botTokenConfigured: Boolean(getTelegramToken_())
  };
  Logger.log(JSON.stringify(summary, null, 2));
  return summary;
}
