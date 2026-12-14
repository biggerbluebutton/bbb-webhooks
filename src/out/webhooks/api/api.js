import express from 'express';
import url from 'url';
import { newLogger } from '../../../common/logger.js';
import Utils from '../utils.js';
import responses from './responses.js';
import { METRIC_NAMES } from '../metrics.js';

// Returns a simple string with a description of the client that made
// the request. It includes the IP address and the user agent.
const clientDataSimple = req => `ip ${Utils.ipFromRequest(req)}, using ${req.headers["user-agent"]}`;

// Cleans up a string with an XML in it removing spaces and new lines from between the tags.
const cleanupXML = string => string.trim().replace(/>\s*/g, '>');
// Web server that listens for API calls and process them.
export default class API {
  static logger = newLogger('api');

  static setStorage (storage) {
    API.storage = storage;
  }

  static respondWithXML(res, msg) {
    msg = cleanupXML(msg);
    API.logger.info(`respond with: ${msg}`);
    res.setHeader("Content-Type", "text/xml");
    res.send(msg);
  }

  constructor(options = {}) {
    this.app = express();

    this._permanentURLs = options.permanentURLs || [];
    this._secret = options.secret;
    this._exporter = options.exporter;
    this._supportedChecksumAlgorithms = options.supportedChecksumAlgorithms;

    this._validateChecksum = this._validateChecksum.bind(this);
    this._handleError = this._handleError.bind(this);

    this._registerRoutes();
  }

  _registerRoutes() {
    this.app.use((req, res, next) => {
      const { method, url, baseUrl, path } = req;

      API.logger.info(`received: ${method} request to ${baseUrl + path}`, {
        clientData: clientDataSimple(req),
        // hooks/create can carry the secret of a hook
        url: Utils.redactQueryParams(url),
      });
      next();
    });

    this.app.get("/bigbluebutton/api/hooks/create", this._validateChecksum, this._create.bind(this));
    this.app.get("/bigbluebutton/api/hooks/destroy", this._validateChecksum, this._destroy.bind(this));
    this.app.get("/bigbluebutton/api/hooks/list", this._validateChecksum, this._list.bind(this));
    this.app.get("/bigbluebutton/api/hooks/ping", (req, res) => {
      res.write("bbb-webhooks API up!");
      res.end();
    });

    // Must be registered last: Express picks the terminal error handler by
    // arity and by position, and routes declared after it are unreachable.
    this.app.use(this._handleError);
  }

  /**
   * _handleError - Terminal error handler for the API router.
   *                Express forwards handler exceptions and rejected handler
   *                promises here. Without it they reach Express' own default
   *                handler, which answers HTML and writes the stack straight to
   *                stderr, bypassing the logger.
   * @param {Error} error - The error raised by an upstream handler.
   * @param {object} req - The request object.
   * @param {object} res - The response object.
   * @param {Function} next - The next middleware in the chain.
   * @private
   */
  /* eslint-disable-next-line no-unused-vars */
  _handleError(error, req, res, next) {
    const urlObj = url.parse(req.url, true);

    API.logger.error('unhandled API error', {
      error: error.stack,
      method: req.method,
      path: urlObj.pathname,
    });

    this._exporter.agent.increment(METRIC_NAMES.API_REQUESTS, {
      method: req.method,
      path: urlObj.pathname,
      returncode: responses.RETURN_CODES.FAILED,
      messageKey: responses.MESSAGE_KEYS.unknownError,
    });

    // The response is already whole - amending it would corrupt it.
    if (res.writableEnded) return;
    // Committed but unfinished: a reset is the only way left to tell the client
    // that what it received is not the whole response.
    if (res.headersSent) {
      res.destroy();
      return;
    }

    res.status(500);
    API.respondWithXML(res, responses.unknownError);
  }

  _isHookPermanent(callbackURL) {
    return this._permanentURLs.some(obj => {
      return obj.url === callbackURL
    });
  }

  async _create(req, res, next) {
    const urlObj = url.parse(req.url, true);
    const callbackURL = urlObj.query["callbackURL"];
    const meetingID = urlObj.query["meetingID"];
    const eventID = urlObj.query["eventID"];
    // Secret to sign the callbacks of this hook with, instead of the shared one
    const secret = urlObj.query["secret"];
    // Meeting ID to report in the events of this hook, instead of the real one
    const originalMeetingID = urlObj.query["originalMeetingID"];
    const rawGetRaw = urlObj.query["getRaw"];
    let returncode = responses.RETURN_CODES.SUCCESS;
    let messageKey;

    if (callbackURL == null) {
      API.respondWithXML(res, responses.missingParamCallbackURL);
      returncode = responses.RETURN_CODES.FAILED;
      messageKey = responses.MESSAGE_KEYS.missingParamCallbackURL;
    } else {
      try {
        // getRaw arrives unvalidated from the query string, so it is parsed
        // inside the guarded section: a malformed value answers with the
        // createHookError XML instead of aborting the handler.
        const getRaw = rawGetRaw ? JSON.parse(rawGetRaw.toLowerCase()) : false;
        const { hook, duplicated } = await API.storage.get().addSubscription({
          callbackURL,
          meetingID,
          eventID,
          secret,
          originalMeetingID,
          permanent: this._isHookPermanent(callbackURL),
          getRaw,
        });

        let msg;

        if (duplicated) {
          msg = responses.createDuplicated(hook.id);
          messageKey = responses.MESSAGE_KEYS.duplicateWarning;
        } else if (hook != null) {
          const { permanent, getRaw } = hook.payload;
          msg = responses.createSuccess(hook.id, permanent, getRaw);
        } else {
          msg = responses.createFailure;
          returncode = responses.RETURN_CODES.FAILED;
          messageKey = responses.MESSAGE_KEYS.createHookError;
        }

        API.respondWithXML(res, msg);
      } catch (error) {
        API.logger.error('error creating hook', error);
        API.respondWithXML(res, responses.createFailure);
        returncode = responses.RETURN_CODES.FAILED;
        messageKey = responses.MESSAGE_KEYS.createHookError;
      }
    }

    this._exporter.agent.increment(METRIC_NAMES.API_REQUESTS, {
      method: req.method,
      path: urlObj.pathname,
      returncode,
      messageKey,
    });
  }

  // Create a permanent hook. Permanent hooks can't be deleted via API and will try to emit a message until it succeed
  async _destroy(req, res, next) {
    const urlObj = url.parse(req.url, true);
    const hookID = urlObj.query["hookID"];
    let returncode = responses.RETURN_CODES.SUCCESS;
    let messageKey;

    if (hookID == null) {
      returncode = responses.RETURN_CODES.FAILED;
      messageKey = responses.MESSAGE_KEYS.missingParamHookID;
      API.respondWithXML(res, responses.missingParamHookID);
    } else {
      try {
        const removed = await API.storage.get().removeSubscription(hookID);
        if (removed) {
          API.respondWithXML(res, responses.destroySuccess);
        } else {
          returncode = responses.RETURN_CODES.FAILED;
          messageKey = responses.MESSAGE_KEYS.destroyMissingHook;
          API.respondWithXML(res, responses.destroyNoHook);
        }
      } catch (error) {
        API.logger.error('error removing hook', error);
        returncode = responses.RETURN_CODES.FAILED;
        messageKey = responses.MESSAGE_KEYS.destroyHookError;
        API.respondWithXML(res, responses.destroyFailure);
      }
    }

    this._exporter.agent.increment(METRIC_NAMES.API_REQUESTS, {
      method: req.method,
      path: urlObj.pathname,
      returncode,
      messageKey,
    });
  }

  _list(req, res, next) {
    let hooks;
    const urlObj = url.parse(req.url, true);
    const meetingID = urlObj.query["meetingID"];
    let returncode = responses.RETURN_CODES.SUCCESS;
    let messageKey;

    try {
      if (meetingID != null) {
        // all the hooks that receive events from this meeting
        hooks = API.storage.get().getAllGlobalHooks();
        hooks = hooks.concat(API.storage.get().findByExternalMeetingID(meetingID));
        hooks = hooks.sort(Utils.sortBy('id'));
      } else {
        // no meetingID, return all hooks
        hooks = API.storage.get().getAll();
      }

      let msg = "<response><returncode>SUCCESS</returncode><hooks>";
      hooks.forEach((hook) => {
        // The secret of a hook is never listed
        const {
          eventID,
          externalMeetingID,
          originalMeetingID,
          callbackURL,
          permanent,
          getRaw,
        } = hook.payload;
        msg += "<hook>";
        msg +=   `<hookID>${hook.id}</hookID>`;
        msg +=   `<callbackURL><![CDATA[${callbackURL}]]></callbackURL>`;
        if (!API.storage.get().isGlobal(hook)) { msg +=   `<meetingID><![CDATA[${externalMeetingID}]]></meetingID>`; }
        if (originalMeetingID != null) { msg +=   `<originalMeetingID><![CDATA[${originalMeetingID}]]></originalMeetingID>`; }
        if (eventID != null) { msg +=   `<eventID>${eventID}</eventID>`; }
        msg +=   `<permanentHook>${permanent}</permanentHook>`;
        msg +=   `<rawData>${getRaw}</rawData>`;
        msg += "</hook>";
      });
      msg += "</hooks></response>";

      API.respondWithXML(res, msg);
    } catch (error) {
      API.logger.error('error listing hooks', error);
      returncode = responses.RETURN_CODES.FAILED;
      messageKey = responses.MESSAGE_KEYS.listHookError;
      API.respondWithXML(res, responses.listFailure);
    }

    this._exporter.agent.increment(METRIC_NAMES.API_REQUESTS, {
      method: req.method,
      path: urlObj.pathname,
      returncode,
      messageKey,
    });
  }

  // Validates the checksum in the request `req`.
  // If it doesn't match BigBlueButton's shared secret, will send an XML response
  // with an error code just like BBB does.
  _validateChecksum(req, res, next) {
    if (Utils.isUrlChecksumValid(req.url, this._secret, this._supportedChecksumAlgorithms)) {
      next();
    } else {
      const urlObj = url.parse(req.url, true);
      API.logger.warn('invalid checksum', { response: responses.checksumError });
      API.respondWithXML(res, responses.checksumError);
      this._exporter.agent.increment(METRIC_NAMES.API_REQUEST_FAILURES_XML, {
        method: req.method,
        path: urlObj.pathname,
        returncode: responses.RETURN_CODES.FAILED,
        messageKey: responses.MESSAGE_KEYS.checksumError,
      });
    }
  }

  start(port, bind) {
    return new Promise((resolve, reject) => {
      // Express registers its own 'error' listener when a callback is passed,
      // so a bind failure arrives here as the first argument rather than as an
      // uncaught exception.
      this.server = this.app.listen(port, bind, (error) => {
        if (error || this.server.address() == null) {
          API.logger.error(`aborting, could not bind to ${bind}:${port}`, error);
          return reject(error || new Error(`API failed to start on ${bind}:${port}`));
        }
        API.logger.info(`listening on port ${port} in ${this.app.settings.env.toUpperCase()} mode`);
        return resolve();
      });
    });
  }

  stop() {
    return new Promise((resolve, reject) => {
      this.server.close((error) => {
        if (error) {
          API.logger.error('error stopping API server', error);
          return reject(error);
        }
        API.logger.info('API server stopped');
        return resolve();
      });
    });
  }
}
