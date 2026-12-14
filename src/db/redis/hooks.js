import {
  v4 as uuidv4,
  v5 as uuidv5,
} from 'uuid';
import { StorageCompartmentKV } from './base-storage.js';

// The database of hooks.
// Used always from memory, but saved to redis for persistence.
//
// Format:
//   { id: Hook }
// Format on redis:
//   * a SET "...:hooks" with all ids
//   * a HASH "...:hook:<id>" for each hook with some of its attributes

// The representation of a hook and its properties. Stored in memory and persisted
// to redis.
// Hooks can be global, receiving callback calls for events from all meetings on the
// server, or for a specific meeting. If an `externalMeetingID` is set in the hook,
// it will only receive calls related to this meeting, otherwise it will be global.
// faster than the callbacks are made. In this case the events will be concatenated
// and send up to 10 events in every post
// A hook can carry its own `secret`, used to sign its callbacks in place of the
// server's shared secret, and an `originalMeetingID`, which replaces the external
// meeting ID in the events it receives.

// Hook fields that must never be written to the logs.
const REDACTED_FIELDS = ['secret'];
const REDACTED = '[redacted]';

class HookCompartment extends StorageCompartmentKV {
  // eventID is saved to redis as a JSON array. A comma separated list is still
  // read, for hooks saved in that format.
  static parseEventID(value) {
    if (value == null) return undefined;
    if (Array.isArray(value)) return value;

    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch (error) {
      // Not JSON: a comma separated list.
    }

    return String(value).split(',');
  }

  // The list of event IDs a hook filters by, lowercase. Takes what the API gets
  // (a comma separated list) or what is restored from redis (an array). Spaces
  // around an ID and empty entries are dropped ("a, b," is a and b); a list
  // with nothing left in it is no filter, not a filter that matches nothing.
  static normalizeEventID(eventID) {
    if (eventID == null) return undefined;
    const list = (Array.isArray(eventID) ? eventID : String(eventID).split(','))
      .map((id) => String(id).trim().toLowerCase())
      .filter((id) => id !== '');

    return list.length > 0 ? list : undefined;
  }

  // A copy of a hook's payload that is safe to log.
  static redact(payload) {
    const redacted = { ...payload };
    REDACTED_FIELDS.forEach((field) => {
      if (redacted[field] != null) redacted[field] = REDACTED;
    });

    return redacted;
  }

  // What StorageItem#print returns (a flat [field, value, ...] list), safe to log.
  static printable(hook) {
    const fields = hook.print();

    return fields.map((value, index) => (
      index % 2 === 1 && REDACTED_FIELDS.includes(fields[index - 1]) ? REDACTED : value
    ));
  }

  static itemDeserializer(data) {
    // hookID destructuring is here for backwards compatibility with previous
    // versions of the hooks app.
    const { id: rID, hookID, ...payload } = data;
    const parsedPayload = {
      callbackURL: payload.callbackURL,
      externalMeetingID: payload.externalMeetingID,
      // Should be an array
      eventID: HookCompartment.parseEventID(payload.eventID),
      // Should be a boolean
      permanent: payload.permanent === 'true',
      // Should be a boolean
      getRaw: payload.getRaw === 'true',
      secret: payload.secret,
      originalMeetingID: payload.originalMeetingID,
    };

    return {
      id: rID || hookID,
      ...parsedPayload,
    };
  }

  constructor(client, prefix, setId, options = {}) {
    super(client, prefix, setId, options);
  }

  _buildPayload({
    callbackURL,
    meetingID = null,
    eventID = null,
    secret = null,
    originalMeetingID = null,
    permanent = false,
    getRaw = false,
  }) {
    if (callbackURL == null) throw new Error('callbackURL is required');

    return {
      callbackURL,
      externalMeetingID: meetingID,
      eventID,
      secret,
      originalMeetingID,
      permanent,
      getRaw,
    }
  }

  setOptions(options) {
    this.permanentURLs = options.permanentURLs;
  }

  getHook(id) {
    return this.find(id);
  }

  isGlobal(item) {
    return item?.payload?.externalMeetingID == null;
  }

  getExternalMeetingID(id) {
    const hook = this.getHook(id);
    return hook?.externalMeetingID;
  }

  // All the hooks registered for a meeting: there is one per callback URL.
  findByExternalMeetingID(externalMeetingID) {
    if (externalMeetingID == null) return [];

    return this.findAllWithField('externalMeetingID', externalMeetingID);
  }

  // The hook that makes a new one for a callback URL a duplicate, if any.
  // A callback URL takes one hook per meeting. A global hook covers every
  // meeting, so it does not share its callback URL with any other hook:
  // the events of a meeting would reach that URL twice.
  findDuplicate(callbackURL, meetingID = null) {
    return this.getAll().find((hook) => hook.payload.callbackURL === callbackURL
      && (meetingID == null
        || this.isGlobal(hook)
        || hook.payload.externalMeetingID === meetingID)) || null;
  }

  async addSubscription({
    id,
    callbackURL,
    meetingID,
    eventID,
    secret,
    originalMeetingID,
    permanent,
    getRaw,
  }) {
    const payload = this._buildPayload({
      callbackURL,
      meetingID,
      eventID: HookCompartment.normalizeEventID(eventID),
      secret,
      originalMeetingID,
      permanent,
      getRaw,
    });

    // The same callback URL can be registered on several meetings
    let hook = this.findDuplicate(callbackURL, payload.externalMeetingID);

    if (hook != null) {
      return {
        duplicated: true,
        hook,
      }
    }

    this.logger.info(`adding a hook with callback URL: [${callbackURL}]`, {
      payload: HookCompartment.redact(payload),
    });
    const finalID = id || (permanent ? uuidv5(callbackURL, uuidv5.URL) : uuidv4());
    hook = await this.save(payload, {
      id: finalID,
      // Meeting hooks can share a callback URL, so it only identifies a global one.
      alias: payload.externalMeetingID == null ? callbackURL : undefined,
    });

    return {
      duplicated: false,
      hook,
    }
  }

  async removeSubscription(hookID) {
    const hook = await this.getSync(hookID);

    if (hook != null && !hook.payload.permanent) {
      let msg = `removing the hook with callback URL: [${hook.payload.callbackURL}],`;
      if (hook.payload.externalMeetingID != null)  msg += ` for the meeting: [${hook.payload.externalMeetingID}]`;
      this.logger.info(msg);
      return this.destroy(hookID);
    }

    return Promise.resolve(false);
  }

  countSync() {
    return this.count();
  }

  getSync(id) {
    return this.find(id);
  }

  getAllGlobalHooks() {
    return this.getAll().filter(hook => this.isGlobal(hook));
  }

  // Gets all mappings from redis to populate the local database.
  async resync() {
    try {
      const mappings = await this.redisClient.sMembers(this.setId);

      this.logger.info(`starting hooks resync, mappings registered: [${mappings}]`);
      if (mappings != null && mappings.length > 0) {
        for (let id of mappings) {
          try {
            const data = await this.redisClient.hGetAll(this.prefix + ":" + id);
            const payloadWithID = this.deserialize(data);

            if (payloadWithID && Object.keys(payloadWithID).length > 0) {
              // A stored hook names its meeting externalMeetingID, addSubscription
              // takes it as meetingID. Without it the hook would come back global
              // and receive the events of every meeting.
              const { externalMeetingID, ...stored } = payloadWithID;
              await this.addSubscription({ ...stored, meetingID: externalMeetingID });
            }
          } catch (error) {
            this.logger.error('error getting information for a mapping from redis', error);
          }
        }

        const stringifiedMappings = this.getAll().map(m => HookCompartment.printable(m));
        this.logger.info(`finished resync, mappings registered: [${stringifiedMappings}]`);
      } else {
        this.logger.info(`finished resync, no mappings registered`);
      }
    } catch (error) {
      this.logger.error('error getting list of mappings from redis', error);
    }
  }

  // Initializes global methods for this model.
  initialize() {
    return this.resync();
  }
}

let Hooks = null;

const init = (redisClient, prefix, setId) => {
  if (Hooks == null) {
    Hooks = new HookCompartment(
      redisClient,
      prefix,
      setId, {
        deserializer: HookCompartment.itemDeserializer,
      },
    );
    return Hooks.initialize();
  }

  return Promise.resolve(Hooks);
}

const get = () => {
  if (Hooks == null) {
    throw new Error('Hooks not initialized');
  }

  return Hooks;
}

export default {
  init,
  get,
}
