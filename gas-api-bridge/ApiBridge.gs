/**
 * GitHub Pages <-> Google Apps Script JSON RPC Bridge
 *
 * วิธีใช้งาน (เลือกอย่างใดอย่างหนึ่ง):
 * 1) เพิ่มไฟล์นี้เป็นสคริปต์ใหม่ในโปรเจกต์ Google Apps Script (ต่อท้าย Code.gs)
 *    หรือนำโค้ด doPost(e) ด้านล่างไปแทนที่ฟังก์ชัน doPost(e) เดิมใน Code.gs
 * 2) กด Deploy > Manage deployments > แก้ไข (Edit) > เลือก Version: New version > Deploy
 *    (ต้องตั้งค่า Execute as: Me และ Who has access: Anyone)
 * 3) นำ Web App URL (.../exec) ไปใส่ใน docs/config.js
 *
 * หมายเหตุ: ฟังก์ชันนี้ยังคงรองรับ Telegram Webhook (doPost) ตามเดิม 100%
 */

const GAS_RPC_ALLOWLIST_ = {
  getInitialData: function (args) { return getInitialData.apply(null, args); },
  loginWithPin: function (args) { return loginWithPin.apply(null, args); },
  logoutSession: function (args) { return logoutSession.apply(null, args); },
  getSettings: function (args) { return getSettings.apply(null, args); },
  uploadSchoolMediaToDrive: function (args) { return uploadSchoolMediaToDrive.apply(null, args); },
  saveSchoolMedia: function (args) { return saveSchoolMedia.apply(null, args); },
  deleteSchoolMedia: function (args) { return deleteSchoolMedia.apply(null, args); },
  saveSchoolLogo: function (args) { return saveSchoolLogo.apply(null, args); },
  deleteSchoolLogo: function (args) { return deleteSchoolLogo.apply(null, args); },
  saveAdvisorSettings: function (args) { return saveAdvisorSettings.apply(null, args); },
  getStudentsForAdvisor: function (args) { return getStudentsForAdvisor.apply(null, args); },
  getStudentQrCardsForAdvisor: function (args) { return getStudentQrCardsForAdvisor.apply(null, args); },
  saveStudent: function (args) { return saveStudent.apply(null, args); },
  toggleStudentStatus: function (args) { return toggleStudentStatus.apply(null, args); },
  importStudentsBatch: function (args) { return importStudentsBatch.apply(null, args); },
  getScheduleForAdvisor: function (args) { return getScheduleForAdvisor.apply(null, args); },
  saveScheduleRow: function (args) { return saveScheduleRow.apply(null, args); },
  verifyScheduleRow: function (args) { return verifyScheduleRow.apply(null, args); },
  importScheduleBatch: function (args) { return importScheduleBatch.apply(null, args); },
  getTeachersForAdvisor: function (args) { return getTeachersForAdvisor.apply(null, args); },
  syncSubjectsFromSchedule: function (args) { return syncSubjectsFromSchedule.apply(null, args); },
  saveTeacher: function (args) { return saveTeacher.apply(null, args); },
  saveTeacherAndSubject: function (args) { return saveTeacherAndSubject.apply(null, args); },
  saveSubject: function (args) { return saveSubject.apply(null, args); },
  unassignTeacherSubject: function (args) { return unassignTeacherSubject.apply(null, args); },
  setAccountPin: function (args) { return setAccountPin.apply(null, args); },
  getMyTeacherProfile: function (args) { return getMyTeacherProfile.apply(null, args); },
  saveMyTeacherProfile: function (args) { return saveMyTeacherProfile.apply(null, args); },
  changeMyPassword: function (args) { return changeMyPassword.apply(null, args); },
  getTelegramStatus: function (args) { return getTelegramStatus.apply(null, args); },
  saveTelegramToken: function (args) { return saveTelegramToken.apply(null, args); },
  configureTelegramWebhook: function (args) { return configureTelegramWebhook.apply(null, args); },
  sendTelegramTestMessage: function (args) { return sendTelegramTestMessage.apply(null, args); },
  getClassLeaderDashboard: function (args) { return getClassLeaderDashboard.apply(null, args); },
  saveHomeworkByLeader: function (args) { return saveHomeworkByLeader.apply(null, args); },
  cancelHomeworkByLeader: function (args) { return cancelHomeworkByLeader.apply(null, args); },
  getTeacherWorkspace: function (args) { return getTeacherWorkspace.apply(null, args); },
  confirmHomeworkByTeacher: function (args) { return confirmHomeworkByTeacher.apply(null, args); },
  saveHomeworkByTeacher: function (args) { return saveHomeworkByTeacher.apply(null, args); },
  getHomeworkSubmissionsForTeacher: function (args) { return getHomeworkSubmissionsForTeacher.apply(null, args); },
  rotateHomeworkQrToken: function (args) { return rotateHomeworkQrToken.apply(null, args); },
  lookupQrCodeForTeacher: function (args) { return lookupQrCodeForTeacher.apply(null, args); },
  confirmSubmissionByTeacher: function (args) { return confirmSubmissionByTeacher.apply(null, args); },
  confirmSubmissionsBatchByTeacher: function (args) { return confirmSubmissionsBatchByTeacher.apply(null, args); },
  getClassLeaderAssistData: function (args) { return getClassLeaderAssistData.apply(null, args); },
  getHomeworkRosterForLeaderAssist: function (args) { return getHomeworkRosterForLeaderAssist.apply(null, args); },
  lookupAssistQrCode: function (args) { return lookupAssistQrCode.apply(null, args); },
  saveAssistedSubmissionsByTeacher: function (args) { return saveAssistedSubmissionsByTeacher.apply(null, args); },
  sendDailySummaryNow: function (args) { return sendDailySummaryNow.apply(null, args); },
  getAdvisorDashboardData: function (args) { return getAdvisorDashboardData.apply(null, args); },
  getReportData: function (args) { return getReportData.apply(null, args); },
  getAuditLogsForAdvisor: function (args) { return getAuditLogsForAdvisor.apply(null, args); }
};

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return ContentService.createTextOutput('OK');
    }
    const payload = JSON.parse(e.postData.contents);

    // 1) คำขอจากหน้าเว็บ GitHub Pages (JSON RPC)
    if (payload && payload.rpcAction === 'call') {
      const fnName = String(payload.fn || '').trim();
      const handler = Object.prototype.hasOwnProperty.call(GAS_RPC_ALLOWLIST_, fnName)
        ? GAS_RPC_ALLOWLIST_[fnName]
        : null;
      if (!handler) {
        return jsonResponse_({ ok: false, error: 'ไม่อนุญาตให้เรียกฟังก์ชัน: ' + fnName });
      }
      const args = Array.isArray(payload.args) ? payload.args : [];
      try {
        const data = handler(args);
        return jsonResponse_({ ok: true, data: data === undefined ? null : data });
      } catch (rpcErr) {
        return jsonResponse_({
          ok: false,
          error: rpcErr && rpcErr.message ? rpcErr.message : String(rpcErr)
        });
      }
    }

    // 2) คำขอจาก Telegram Webhook
    handleTelegramUpdate_(payload);
    return ContentService.createTextOutput('OK');
  } catch (err) {
    safeLogError_('doPost', err);
    return ContentService.createTextOutput('OK');
  }
}
