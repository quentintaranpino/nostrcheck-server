import { Application } from "express";
import express from "express";
import cors from "cors";

import { limiter } from "../lib/security/core.js";
import { getHostInfo } from "../lib/utils.js";
import { needSettingsOpen, needSettingsOpenForSome } from "../lib/settings-lock.js";
import { getModuleInfo } from "../lib/config/core.js";
import { ipGateMiddleware, multipartUploadMiddleware } from "../lib/middleware/upload.js";

import {
    deleteDBRecord,
    serverStatus,
    StopServer,
    resetUserPassword,
    updateDBRecord,
    decideAddresses,
    tryModel,
    insertDBRecord,
    updateSettings,
    getModuleData,
    getModuleCountData,
    moderateDBRecord,
    banDBRecord,
    updateSettingsFile,
    serverUpdates,
    serverInsights, relayStorage, serverBackups, findPeople,
    getMediaModerationData,
    getModerationVideoPreview,
    bulkModerateRecords, dismissReports,
    getBannedObjectStatus,
    deleteBannedObject,
    deleteBannedObjectsBulk,
    recategorizeBans,
    applyCloudflareRules,
} from "../controllers/admin.js";

const adminCORS = {
    origin: getHostInfo("").url,
    Credentials: true,
}

export const loadAdminEndpoint = async (app: Application, version: string): Promise<void> => {

    if (version !== "v2") return;

    const base = `/api/${version}${getModuleInfo("admin", "")?.path}`;

    // Stop the server
    app.post(`${base}/stop`, limiter(), cors(adminCORS), StopServer);

    // Get server status
    app.get(`${base}/status`, limiter(), cors(adminCORS), serverStatus);

    // Get server updates
    app.get(`${base}/updates`, limiter(), cors(adminCORS), serverUpdates);

    // Figures of the dashboard overview beyond the counters
    app.get(`${base}/insights`, limiter(), cors(adminCORS), serverInsights);

    // The copy of the relay events in the database
    app.get(`${base}/backups`, limiter(), cors(adminCORS), serverBackups);
    app.post(`${base}/backups`, limiter(), cors(adminCORS), express.json(), serverBackups);
    app.get(`${base}/relaystorage`, limiter(), cors(adminCORS), relayStorage);
    app.post(`${base}/relaystorage`, limiter(), cors(adminCORS), express.json(), needSettingsOpen, relayStorage);

    // Names for the forms of the dashboard
    app.get(`${base}/people`, limiter(), cors(adminCORS), findPeople);

    // Reset user password
    app.post(`${base}/resetpassword`, limiter(), cors(adminCORS), express.json(), resetUserPassword);

    // Update/insert/delete/moderate DB records
    app.post(`${base}/updaterecord`, limiter(), cors(adminCORS), express.json(), needSettingsOpenForSome, updateDBRecord);
    app.post(`${base}/insertrecord`, limiter(), cors(adminCORS), express.json(), needSettingsOpenForSome, insertDBRecord);
    app.post(`${base}/deleterecord`, limiter(), cors(adminCORS), express.json(), deleteDBRecord);
    app.post(`${base}/moderaterecord`, limiter(), cors(adminCORS), express.json(), moderateDBRecord);
    app.post(`${base}/ban`, limiter(), cors(adminCORS), express.json(), banDBRecord);
    app.post(`${base}/objectstatus`, limiter(), cors(adminCORS), express.json(), getBannedObjectStatus);
    app.post(`${base}/deleteobject`, limiter(), cors(adminCORS), express.json(), deleteBannedObject);
    app.post(`${base}/deleteobjects`, limiter(), cors(adminCORS), express.json(), deleteBannedObjectsBulk);
    app.post(`${base}/recategorizeban`, limiter(), cors(adminCORS), express.json(), recategorizeBans);
    app.post(`${base}/trymodel`, limiter(), cors(adminCORS), express.json(), needSettingsOpen, tryModel);
    app.post(`${base}/cloudflarewaf`, limiter(), cors(adminCORS), needSettingsOpen, applyCloudflareRules);

    // Update settings
    app.post(`${base}/updatesettings`, limiter(), cors(adminCORS), express.json(), needSettingsOpen, updateSettings);

    // Upload frontend settings file (handles files)
    app.post(`${base}/updatesettingsfile`, limiter(), cors(adminCORS), ipGateMiddleware(), needSettingsOpen, multipartUploadMiddleware(), updateSettingsFile);

    // Module data endpoints
    app.get(`${base}/moduledata`, limiter(), cors(adminCORS), getModuleData);
    app.get(`${base}/modulecountdata`, limiter(), cors(adminCORS), getModuleCountData);

    // Moderation gallery: paged thumbnails and batch actions
    app.get(`${base}/mediamoderation`, limiter(), cors(adminCORS), getMediaModerationData);
    app.get(`${base}/mediapreview/:pubkey/:filename`, cors(adminCORS), getModerationVideoPreview);
    app.post(`${base}/doubts/decide`, limiter(), cors(adminCORS), express.json(), decideAddresses);
    app.post(`${base}/reports/dismiss`, limiter(), cors(adminCORS), express.json(), dismissReports);
    app.post(`${base}/bulkmoderate`, limiter(), cors(adminCORS), express.json(), bulkModerateRecords);

    // Ban a remote source
    app.post(`${base}/ban`, limiter(), cors(adminCORS), express.json(), banDBRecord);

};