import { describe, it, before, after, beforeEach, afterEach } from 'mocha';
import { inspect } from 'node:util';
import request from 'supertest';
import config from 'config';
import sinon from 'sinon';
import Utils from '../../src/out/webhooks/utils.js';
import responses from '../../src/out/webhooks/api/responses.js';
import API from '../../src/out/webhooks/api/api.js';
import Hook from '../../src/db/redis/hooks.js';
import UserMapping from '../../src/db/redis/user-mapping.js';
import Helpers from './helpers.js'
import HooksPostCatcher from './hooks-post-catcher.js';

const MODULES = config.get('modules');
const WH_CONFIG = MODULES['../out/webhooks/index.js']?.config;
const CHECKSUM_ALGORITHM = 'sha1';
const WEBHOOKS_SUITE = process.env.WEBHOOKS_SUITE ? process.env.WEBHOOKS_SUITE === 'true' : false;
const ALL_TESTS = process.env.ALL_TESTS ? process.env.ALL_TESTS === 'true' : true;

export default function suite({
  application,
  redisClient,
  sharedSecret,
  testChannel,
  force,
}) {
  if (!WEBHOOKS_SUITE && !force) return;

  before((done) => {
    done();
  });

  beforeEach((done) => {
    const hooks = Hook.get().getAllGlobalHooks();

    hooks.forEach((hook) => {
      Helpers.flushredis(hook);
    });

    done();
  })

  after((done) => {
    const hooks = Hook.get().getAllGlobalHooks();

    hooks.forEach((hook) => {
      Helpers.flushredis(hook);
    });

    done();
  });

  // Registers a hook through the API, as a BBB API consumer would.
  const createHookViaApi = (cbUrl, extraParams = '') => {
    const createPath = `${Helpers.port}${Helpers.apiPath}create/?callbackURL=${HooksPostCatcher.encodeForUrl(cbUrl)}${extraParams}`;
    const checksum = Utils.checksumAPI(Helpers.url + createPath, sharedSecret, CHECKSUM_ALGORITHM);

    return request(Helpers.url)
      .get(`${createPath}&checksum=${checksum}`)
      .expect('Content-Type', /text\/xml/)
      .expect(200);
  };

  const listHooksViaApi = (query = '') => {
    const listPath = `${Helpers.port}${Helpers.apiPath}list/${query}`;
    const checksum = Utils.checksumAPI(Helpers.url + listPath, sharedSecret, CHECKSUM_ALGORITHM);

    return request(Helpers.url)
      .get(`${listPath}${query ? '&' : '?'}checksum=${checksum}`)
      .expect('Content-Type', /text\/xml/)
      .expect(200);
  };

  const hookIdFrom = (res) => (res.text.match(/<hookID>([^<]+)<\/hookID>/) || [])[1];

  const removeHooksWithCallback = async (...callbackURLs) => {
    for (const hook of Hook.get().getAll()) {
      if (callbackURLs.includes(hook.payload.callbackURL)) {
        await Hook.get().removeSubscription(hook.id);
      }
    }
  };

  const firstCallbackEvent = (catcher) => new Promise((resolve, reject) => {
    catcher.once('callback', (body) => {
      try {
        resolve(JSON.parse(body?.event)[0]);
      } catch (error) {
        reject(error);
      }
    });
  });

  // Mirrors CallbackEmitter._dispatch: the checksum covers the callback URL,
  // the urlencoded body and the secret the callback is signed with.
  const callbackChecksum = (cbUrl, body, secret) => {
    const bodyString = new URLSearchParams(body).toString();
    const algorithm = WH_CONFIG?.hookChecksumAlgorithm || 'sha1';

    return Utils.shaHex(`${cbUrl}${bodyString}${secret}`, algorithm);
  };

  const within = (promise, ms, message) => {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    });

    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  };

  // A service restart, as far as the hooks database goes: an empty in-memory
  // store repopulated from what redis holds.
  const restartHooksStore = async () => {
    const store = Hook.get();
    store.localStorage = {};
    await store.resync();
  };

  describe('GET /hooks/list permanent', () => {
    it('should list permanent hook', (done) => {
      let getUrl = Utils.checksumAPI(
        Helpers.url + Helpers.listUrl,
        sharedSecret, CHECKSUM_ALGORITHM
      );
      getUrl = Helpers.listUrl + '?checksum=' + getUrl

      request(Helpers.url)
        .get(getUrl)
        .expect('Content-Type', /text\/xml/)
        .expect(200, () => {
          const hooks = Hook.get().getAllGlobalHooks();
          if (hooks && hooks.some(hook => hook.payload.permanent)) {
            done();
          } else {
            done(new Error ("permanent hook was not created"));
          }
        })
    })
  });

  describe('GET /hooks/destroy', () => {
    before((done) => {
      Hook.get().addSubscription({
        callbackURL: Helpers.callback,
        permanent: false,
        getRaw: false,
      }).then(() => { done(); }).catch(done);
    });

    it('should destroy a hook', (done) => {
      const hooks = Hook.get().getAllGlobalHooks();
      const hook = hooks[hooks.length-1].id;
      let getUrl = Utils.checksumAPI(
        Helpers.url + Helpers.destroyUrl(hook),
        sharedSecret,
        CHECKSUM_ALGORITHM,
      );
      getUrl = Helpers.destroyUrl(hook) + '&checksum=' + getUrl

      request(Helpers.url)
        .get(getUrl)
        .expect('Content-Type', /text\/xml/)
        .expect(200, () => {
          const hooks = Hook.get().getAllGlobalHooks();
          if (hooks && hooks.every(hook => hook.payload.callbackURL != Helpers.callback)) {
            done();
          } else {
            done(new Error("hook was not destroyed"));
          }
        })
    })
  });

  describe('GET /hooks/destroy permanent hook', () => {
    it('should not destroy the permanent hook', (done) => {
      let getUrl = Utils.checksumAPI(
        Helpers.url + Helpers.destroyPermanent,
        sharedSecret,
        CHECKSUM_ALGORITHM,
      ); getUrl = Helpers.destroyPermanent + '&checksum=' + getUrl
      request(Helpers.url)
        .get(getUrl)
        .expect('Content-Type', /text\/xml/)
        .expect(200, () => {
          const hooks = Hook.get().getAllGlobalHooks();
          if (hooks && hooks.some(hook => hook.payload.callbackURL == WH_CONFIG.permanentURLs[0].url)) {
            done();
          } else {
            done(new Error("should not delete permanent"));
          }
        })
    })
  });

  describe('GET /hooks/create getRaw hook', () => {
    after((done) => {
      const hooks = Hook.get().getAllGlobalHooks();
      Hook.get().removeSubscription(hooks[hooks.length-1].id)
        .then(() => { done(); })
        .catch(done);
    });

    it('should create a hook with getRaw=true', (done) => {
      let getUrl = Utils.checksumAPI(
        Helpers.url + Helpers.createUrl + Helpers.createRaw,
        sharedSecret,
        CHECKSUM_ALGORITHM,
      );
      getUrl = Helpers.createUrl + '&checksum=' + getUrl + Helpers.createRaw

      request(Helpers.url)
        .get(getUrl)
        .expect('Content-Type', /text\/xml/)
        .expect(200, () => {
          const hooks = Hook.get().getAllGlobalHooks();
          if (hooks && hooks.some((hook) => { return hook.payload.getRaw })) {
            done();
          } else {
            done(new Error("getRaw hook was not created"))
          }
        })
    })
  });

  describe('GET /hooks/create with a malformed getRaw', () => {
    const cbUrl = 'http://127.0.0.1:3014/callback';

    it('should answer createHookError and register nothing', (done) => {
      const createPath = `${Helpers.port}${Helpers.apiPath}create/?callbackURL=${HooksPostCatcher.encodeForUrl(cbUrl)}&getRaw=notabool`;
      const checksum = Utils.checksumAPI(Helpers.url + createPath, sharedSecret, CHECKSUM_ALGORITHM);

      request(Helpers.url)
        .get(`${createPath}&checksum=${checksum}`)
        .expect('Content-Type', /text\/xml/)
        .expect(200, (err, res) => {
          if (err) return done(err);
          if (!res.text.includes(responses.MESSAGE_KEYS.createHookError)) {
            return done(new Error(`expected createHookError, got: ${res.text}`));
          }
          if (Hook.get().findByField('callbackURL', cbUrl)) {
            return done(new Error("hook was registered despite the malformed getRaw"));
          }
          return done();
        })
    })
  });

  describe('unhandled errors in API handlers', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('should answer XML instead of the default HTML error page', (done) => {
      // ipFromRequest runs in the request logging middleware, ahead of every
      // route, so throwing there reaches the router's terminal error handler.
      sinon.stub(Utils, 'ipFromRequest').throws(new Error('boom'));

      request(Helpers.url)
        .get(`${Helpers.port}${Helpers.apiPath}ping`)
        .expect('Content-Type', /text\/xml/)
        .expect(500, (err, res) => {
          if (err) return done(err);
          if (!res.text.includes(responses.MESSAGE_KEYS.unknownError)) {
            return done(new Error(`expected unknownError, got: ${res.text}`));
          }
          return done();
        })
    })
  });

  describe('GET /hooks/create without checksum', () => {
    it('should return 200 response with checksumError key', (done) => {
      request(Helpers.url)
        .get(Helpers.createUrl)
        .expect('Content-Type', /text\/xml/)
        .expect(200, (err, res) => {
          if (res.text.includes('checksumError')) {
            done();
          } else {
            done(new Error("Incorrect checksumError response: " + res.text));
          }
        })
    })
  });

  describe('/POST mapped message', () => {
    let catcher;

    before((done) => {
      catcher = new HooksPostCatcher(WH_CONFIG.permanentURLs[1].url);
      const hooks = Hook.get().getAllGlobalHooks();
      const hook = hooks[0];
      Helpers.flushredis(hook);
      catcher.start().then(() => {
        done();
      });
    });

    after((done) => {
      const hooks = Hook.get().getAllGlobalHooks();
      const hook = hooks[0];
      Helpers.flushredis(hook);
      catcher.stop();
      done();
    })

    it('should post mapped message ', (done) => {
      catcher.once('callback', (body) => {
        try {
          let parsed = JSON.parse(body?.event);
          if (parsed[0].data?.id) {
            done();
          } else {
            done(new Error("unmapped message"));
          }
        } catch (error) {
          done(error);
        }
      });

      redisClient.publish(testChannel, JSON.stringify(Helpers.rawMessage));
    })
  });

  describe('/POST mapped rap-post-events-ended message', () => {
    let catcher;

    before((done) => {
      catcher = new HooksPostCatcher(WH_CONFIG.permanentURLs[1].url);
      const hooks = Hook.get().getAllGlobalHooks();
      const hook = hooks[0];
      Helpers.flushredis(hook);
      catcher.start().then(() => {
        done();
      });
    });

    after((done) => {
      const hooks = Hook.get().getAllGlobalHooks();
      const hook = hooks[0];
      Helpers.flushredis(hook);
      catcher.stop();
      done();
    })

    it('should post mapped rap-post-events-ended message', (done) => {
      catcher.once('callback', (body) => {
        try {
          const parsed = JSON.parse(body?.event);
          const { id, attributes } = parsed[0].data || {};
          if (id === 'rap-post-events-ended'
            && attributes['record-id'] === Helpers.rawMessagePostEventsEnded.payload.record_id
            && attributes.success === true
            && attributes.workflow === 'post_events_mconf_data'
            && attributes.data?.activities?.length > 0) {
            done();
          } else {
            done(new Error("incorrectly mapped rap-post-events-ended message: " + body?.event));
          }
        } catch (error) {
          done(error);
        }
      });

      redisClient.publish(testChannel, JSON.stringify(Helpers.rawMessagePostEventsEnded));
    })
  });

  describe('/POST mapped user-role-changed message', () => {
    let catcher;

    before((done) => {
      catcher = new HooksPostCatcher(WH_CONFIG.permanentURLs[1].url);
      const hooks = Hook.get().getAllGlobalHooks();
      const hook = hooks[0];
      Helpers.flushredis(hook);
      catcher.start().then(() => {
        done();
      });
    });

    // Flushing Redis leaves the in-memory user mapping cache intact
    afterEach(() => {
      const { changedBy } = Helpers.rawMessageUserRoleChanged.core.body;
      return UserMapping.get().removeMapping(changedBy);
    });

    after((done) => {
      const hooks = Hook.get().getAllGlobalHooks();
      const hook = hooks[0];
      Helpers.flushredis(hook);
      catcher.stop();
      done();
    })

    it('should report the affected user and update its stored role', (done) => {
      const { body: roleChange } = Helpers.rawMessageUserRoleChanged.core;
      const onCallback = (body) => {
        try {
          const parsed = JSON.parse(body?.event);
          const { id, attributes } = parsed[0].data || {};
          // user-joined is only delivered after its user mapping is stored
          if (id === 'user-joined') {
            redisClient.publish(testChannel, JSON.stringify(Helpers.rawMessageUserRoleChanged));
            return;
          }

          catcher.removeListener('callback', onCallback);
          const storedUser = UserMapping.get().getUser(roleChange.userId);
          if (id === 'user-role-changed'
            && attributes.user['internal-user-id'] === roleChange.userId
            && attributes.user.role === roleChange.role
            && attributes.user['changed-by']?.['internal-user-id'] === roleChange.changedBy
            && attributes.user['changed-by']?.['external-user-id'] === ''
            && storedUser?.role === roleChange.role) {
            done();
          } else {
            done(new Error("incorrectly mapped user-role-changed message: " + body?.event));
          }
        } catch (error) {
          done(error);
        }
      };

      catcher.on('callback', onCallback);
      redisClient.publish(testChannel, JSON.stringify(Helpers.rawMessageUserJoined));
    })

    it('should resolve the external ID of the user who changed the role', (done) => {
      const { body: roleChange } = Helpers.rawMessageUserRoleChanged.core;
      // extId differs from intId, so echoing the internal ID fails the test
      const changerExtId = 'ext-moderator-0001';
      const changerJoined = JSON.parse(JSON.stringify(Helpers.rawMessageUserJoined));
      changerJoined.envelope.routing.userId = roleChange.changedBy;
      changerJoined.core.header.userId = roleChange.changedBy;
      changerJoined.core.body.intId = roleChange.changedBy;
      changerJoined.core.body.extId = changerExtId;

      const onCallback = (body) => {
        try {
          const { id, attributes } = JSON.parse(body?.event)[0].data || {};
          if (id === 'user-joined') {
            const next = attributes.user['internal-user-id'] === roleChange.changedBy
              ? Helpers.rawMessageUserJoined
              : Helpers.rawMessageUserRoleChanged;
            redisClient.publish(testChannel, JSON.stringify(next));
            return;
          }

          catcher.removeListener('callback', onCallback);
          const changedBy = attributes?.user?.['changed-by'];
          if (id === 'user-role-changed'
            && changedBy?.['internal-user-id'] === roleChange.changedBy
            && changedBy?.['external-user-id'] === changerExtId) {
            done();
          } else {
            done(new Error("changed-by not resolved: " + body?.event));
          }
        } catch (error) {
          done(error);
        }
      };

      catcher.on('callback', onCallback);
      redisClient.publish(testChannel, JSON.stringify(changerJoined));
    })
  });

  describe('/POST raw message', () => {
    let catcher;

    before((done) => {
      catcher = new HooksPostCatcher(WH_CONFIG.permanentURLs[0].url);
      const hooks = Hook.get().getAllGlobalHooks();
      const hook = hooks[0];
      Helpers.flushredis(hook);
      catcher.start().then(() => {
        done();
      });
    });

    after((done) => {
      catcher.stop();
      const hooks = Hook.get().getAllGlobalHooks();
      Hook.get().removeSubscription(hooks[hooks.length-1].id)
        .then(() => { done(); })
        .catch(done);
      Helpers.flushredis(hooks[hooks.length-1]);
    });

    it('should post raw message ', (done) => {
      catcher.once('callback', (body) => {
        try {
          let parsed = JSON.parse(body?.event);
          if (parsed[0]?.envelope?.name == Helpers.rawMessage.envelope.name) {
            done();
          } else {
            done(new Error("message is not raw"));
          }
        } catch (error) {
          done(error);
        }
      });

      redisClient.publish(testChannel, JSON.stringify(Helpers.rawMessage));
    })
  });

  describe('GET /hooks/create with meetingID', () => {
    const meetingId = 'test-create-with-meetingID';
    const cbUrl = 'http://127.0.0.1:3012/callback';

    after((done) => {
      const callbackHook = Hook.get().findByField('callbackURL', cbUrl);

      if (callbackHook) {
        Hook.get().removeSubscription(callbackHook.id)
          .then(() => { done(); })
          .catch(done);
      } else {
        done();
      }
    });

    it('should register hook with meetingID and list it with meetingID', (done) => {
      const encodedCb = HooksPostCatcher.encodeForUrl(cbUrl);
      const createPath = `${Helpers.port}${Helpers.apiPath}create/?callbackURL=${encodedCb}&meetingID=${encodeURIComponent(meetingId)}`;
      const checksum = Utils.checksumAPI(Helpers.url + createPath, sharedSecret, CHECKSUM_ALGORITHM);
      const createUrl = `${createPath}&checksum=${checksum}`;

      request(Helpers.url)
        .get(createUrl)
        .expect('Content-Type', /text\/xml/)
        .expect(200)
        .then(() => {
          // List by meetingID and expect a hook with the provided meetingID tag
          const listPath = `${Helpers.port}${Helpers.apiPath}list/?meetingID=${encodeURIComponent(meetingId)}`;
          const listChecksum = Utils.checksumAPI(Helpers.url + listPath, sharedSecret, CHECKSUM_ALGORITHM);
          const listUrl = `${listPath}&checksum=${listChecksum}`;

          return request(Helpers.url)
            .get(listUrl)
            .expect('Content-Type', /text\/xml/)
            .expect(200)
            .then((res) => {
              const body = res.text || '';
              if (!body.includes(`<meetingID><![CDATA[${meetingId}]]></meetingID>`)) {
                throw new Error(`meetingID tag missing in list response. Body: ${body}`);
              }
              if (!body.includes(`<![CDATA[${cbUrl}]]>`)) {
                throw new Error(`callbackURL missing in list response. Body: ${body}`);
              }
            });
        })
        .then(() => done())
        .catch(done);
    });
  });

  describe('GET /hooks/create with a per-hook secret', () => {
    const cbUrl = 'http://127.0.0.1:3015/callback';
    const customSecret = 'per-hook-secret';
    let catcher;

    before(async () => {
      await removeHooksWithCallback(cbUrl);
      catcher = await Helpers.createHooksCatcher(cbUrl);
    });

    after(async () => {
      Helpers.stopHooksCatcher(catcher);
      await removeHooksWithCallback(cbUrl);
    });

    it('should store the secret, omit it from /hooks/list and sign callbacks with it', (done) => {
      // The request URL carries the checksum the hook was signed with
      const callback = new Promise((resolve) => catcher.once('callback:request', resolve));

      createHookViaApi(cbUrl, `&secret=${encodeURIComponent(customSecret)}`)
        .then(() => {
          const hook = Hook.get().findByField('callbackURL', cbUrl);
          if (hook?.payload?.secret !== customSecret) {
            throw new Error(`hook secret not stored. Payload: ${JSON.stringify(hook?.payload)}`);
          }

          return listHooksViaApi();
        })
        .then((res) => {
          const body = res.text || '';
          if (!body.includes(`<![CDATA[${cbUrl}]]>`)) {
            throw new Error(`callbackURL missing in list response. Body: ${body}`);
          }
          if (body.includes(customSecret)) {
            throw new Error(`hook secret leaked in list response. Body: ${body}`);
          }

          redisClient.publish(testChannel, JSON.stringify(Helpers.rawMessage));
          return callback;
        })
        .then(({ url: requestUrl, body }) => {
          const received = new URL(requestUrl, cbUrl).searchParams.get('checksum');
          const expected = callbackChecksum(cbUrl, body, customSecret);
          if (received !== expected) {
            throw new Error(`callback not signed with the per-hook secret. Got ${received}, expected ${expected}`);
          }
        })
        .then(() => done())
        .catch(done);
    });
  });

  describe('GET /hooks/create with originalMeetingID', () => {
    const maskedCallbackUrl = 'http://127.0.0.1:3016/callback';
    const plainCallbackUrl = 'http://127.0.0.1:3017/callback';
    const originalMeetingID = 'masked-external-meeting-id';
    const meetingExtId = 'create-with-originalMeetingID-ext-id';
    const meetingIntId = 'create-with-originalMeetingID-int-id';
    const meetingCreatedEvent = JSON.parse(JSON.stringify(Helpers.rawMessageMeetingCreated));
    meetingCreatedEvent.core.body.props.meetingProp.extId = meetingExtId;
    meetingCreatedEvent.core.body.props.meetingProp.intId = meetingIntId;
    let maskedCatcher, plainCatcher;

    before(async () => {
      await removeHooksWithCallback(maskedCallbackUrl, plainCallbackUrl);
      maskedCatcher = await Helpers.createHooksCatcher(maskedCallbackUrl);
      plainCatcher = await Helpers.createHooksCatcher(plainCallbackUrl);
    });

    after(async () => {
      Helpers.stopHooksCatcher(maskedCatcher);
      Helpers.stopHooksCatcher(plainCatcher);
      await removeHooksWithCallback(maskedCallbackUrl, plainCallbackUrl);
    });

    it('should store it, list it and replace external-meeting-id only for that hook', (done) => {
      createHookViaApi(maskedCallbackUrl, `&originalMeetingID=${encodeURIComponent(originalMeetingID)}`)
        .then(() => createHookViaApi(plainCallbackUrl))
        .then(() => {
          const masked = Hook.get().findByField('callbackURL', maskedCallbackUrl);
          const plain = Hook.get().findByField('callbackURL', plainCallbackUrl);
          if (masked?.payload?.originalMeetingID !== originalMeetingID) {
            throw new Error(`originalMeetingID not stored. Payload: ${JSON.stringify(masked?.payload)}`);
          }
          if (plain?.payload?.originalMeetingID != null) {
            throw new Error(`originalMeetingID set on a hook created without it. Payload: ${JSON.stringify(plain?.payload)}`);
          }

          return listHooksViaApi();
        })
        .then((res) => {
          const body = res.text || '';
          const tag = `<originalMeetingID><![CDATA[${originalMeetingID}]]></originalMeetingID>`;
          if (!body.includes(tag)) {
            throw new Error(`originalMeetingID tag missing in list response. Body: ${body}`);
          }
          if (body.split('<originalMeetingID>').length !== 2) {
            throw new Error(`originalMeetingID tag expected on exactly one hook. Body: ${body}`);
          }

          const callbacks = Promise.all([
            firstCallbackEvent(maskedCatcher),
            firstCallbackEvent(plainCatcher),
          ]);
          redisClient.publish(testChannel, JSON.stringify(meetingCreatedEvent));

          return callbacks;
        })
        .then(([maskedEvent, plainEvent]) => {
          const maskedMeeting = maskedEvent?.data?.attributes?.meeting;
          const plainMeeting = plainEvent?.data?.attributes?.meeting;
          if (maskedEvent?.data?.id !== 'meeting-created') {
            throw new Error(`unexpected event for the masked hook: ${JSON.stringify(maskedEvent)}`);
          }
          if (maskedMeeting?.['external-meeting-id'] !== originalMeetingID) {
            throw new Error(`external-meeting-id not replaced for the masked hook. Got: ${JSON.stringify(maskedMeeting)}`);
          }
          if (maskedMeeting?.['internal-meeting-id'] !== meetingIntId) {
            throw new Error(`internal-meeting-id altered for the masked hook. Got: ${JSON.stringify(maskedMeeting)}`);
          }
          if (plainMeeting?.['external-meeting-id'] !== meetingExtId) {
            throw new Error(`external-meeting-id altered for a hook without originalMeetingID. Got: ${JSON.stringify(plainMeeting)}`);
          }
        })
        .then(() => done())
        .catch(done);
    });
  });

  // How a hosting platform registers the hooks of its tenants: one hook per
  // meeting, each with the tenant's own secret, meeting ID and event filter.
  describe('hooks of two tenants on the same server', () => {
    const tenants = [{
      cbUrl: 'http://127.0.0.1:3024/callback?meetingID=weekly-sync',
      catcherUrl: 'http://127.0.0.1:3024/callback',
      secret: 'first-tenant-secret',
      originalMeetingID: 'weekly-sync',
      extId: 'two-tenants-first-ext-id',
      intId: 'two-tenants-first-int-id',
    }, {
      cbUrl: 'http://127.0.0.1:3025/callback?meetingID=weekly-sync',
      catcherUrl: 'http://127.0.0.1:3025/callback',
      secret: 'second-tenant-secret',
      originalMeetingID: 'weekly-sync',
      extId: 'two-tenants-second-ext-id',
      intId: 'two-tenants-second-int-id',
    }];
    const eventFor = (tenant, base) => {
      const event = JSON.parse(JSON.stringify(base));
      if (event.core.body.props) {
        event.core.body.props.meetingProp.extId = tenant.extId;
        event.core.body.props.meetingProp.intId = tenant.intId;
      } else {
        event.envelope.routing.meetingId = tenant.intId;
        event.core.header.meetingId = tenant.intId;
      }

      return event;
    };

    before(async () => {
      await removeHooksWithCallback(...tenants.map((tenant) => tenant.cbUrl));
      for (const tenant of tenants) {
        tenant.catcher = await Helpers.createHooksCatcher(tenant.catcherUrl);
        tenant.requests = [];
        tenant.catcher.on('callback:request', (req) => tenant.requests.push(req));
        await createHookViaApi(tenant.cbUrl, `&meetingID=${tenant.extId}`
          + `&originalMeetingID=${tenant.originalMeetingID}`
          + `&secret=${tenant.secret}`
          + '&eventID=meeting-created');
      }
    });

    after(async () => {
      tenants.forEach((tenant) => Helpers.stopHooksCatcher(tenant.catcher));
      await removeHooksWithCallback(...tenants.map((tenant) => tenant.cbUrl));
    });

    it('should send each tenant only its own events, masked and signed with its secret', async () => {
      const allReceived = Promise.all(tenants.map((tenant) => new Promise((resolve) => {
        tenant.catcher.once('callback', resolve);
      })));

      tenants.forEach((tenant) => {
        redisClient.publish(testChannel, JSON.stringify(eventFor(tenant, Helpers.rawMessageMeetingCreated)));
        // Filtered out by eventID=meeting-created
        redisClient.publish(testChannel, JSON.stringify(eventFor(tenant, Helpers.rawMessageUserJoined)));
      });

      await within(allReceived, 2000, 'a tenant did not receive the event of its meeting');
      // Leave room for a callback that should not happen
      await new Promise((resolve) => setTimeout(resolve, 300));

      tenants.forEach((tenant) => {
        if (tenant.requests.length !== 1) {
          throw new Error(`expected exactly one callback for ${tenant.cbUrl}, got ${tenant.requests.length}: ${JSON.stringify(tenant.requests)}`);
        }

        const [{ url: requestUrl, body }] = tenant.requests;
        const event = JSON.parse(body.event)[0];
        const meeting = event?.data?.attributes?.meeting;
        if (event?.data?.id !== 'meeting-created' || meeting?.['internal-meeting-id'] !== tenant.intId) {
          throw new Error(`${tenant.cbUrl} received an event that is not its own: ${JSON.stringify(event)}`);
        }
        if (meeting?.['external-meeting-id'] !== tenant.originalMeetingID) {
          throw new Error(`external-meeting-id not masked for ${tenant.cbUrl}: ${JSON.stringify(meeting)}`);
        }

        const received = new URL(requestUrl, tenant.catcherUrl).searchParams.get('checksum');
        const expected = callbackChecksum(tenant.cbUrl, body, tenant.secret);
        if (received !== expected) {
          throw new Error(`callback to ${tenant.cbUrl} not signed with its own secret`);
        }
      });
    });
  });

  describe('delivery to meeting-scoped hooks', () => {
    let scopedHookId, globalHookId;
    let scopedCatcher, globalCatcher;
    const meetingExtId = Helpers.rawMessageMeetingCreated.core.body.props.meetingProp.extId;
    const meetingIntId = Helpers.rawMessageMeetingCreated.core.body.props.meetingProp.intId;
    const globalExtId = 'delivery-to-meeting-scoped-hooks-other-external-id';
    const globalIntId = 'delivery-to-meeting-scoped-hooks-other-internal-id';
    const scopedCallbackUrl = 'http://127.0.0.1:3011/callback';
    const globalCallbackUrl = 'http://127.0.0.1:3013/callback';

    // Events to be used: scoped meeting-created and user-joined, and global meeting-created
    const scopedJoinEvent = JSON.parse(JSON.stringify(Helpers.rawMessageUserJoined));
    scopedJoinEvent.envelope.routing.meetingId = meetingIntId;
    const scopedEvents = [Helpers.rawMessageMeetingCreated,
      scopedJoinEvent,
    ];
    const globalEvent = JSON.parse(JSON.stringify(Helpers.rawMessageMeetingCreated));
    globalEvent.core.body.props.meetingProp.extId = globalExtId;
    globalEvent.core.body.props.meetingProp.intId = globalIntId;
    const globalEvents = [globalEvent];

    before(async () => {
      const staleScoped = Hook.get().findByField('callbackURL', scopedCallbackUrl);
      if (staleScoped?.id) await Hook.get().removeSubscription(staleScoped.id);
      const staleGlobal = Hook.get().findByField('callbackURL', globalCallbackUrl);
      if (staleGlobal?.id) await Hook.get().removeSubscription(staleGlobal.id);

      scopedCatcher = await Helpers.createHooksCatcher(scopedCallbackUrl);
      globalCatcher = await Helpers.createHooksCatcher(globalCallbackUrl);

      // Register global hook to account for global events
      const globalCbUrl = HooksPostCatcher.encodeForUrl(globalCallbackUrl);
      const globalCreatePath = `${Helpers.port}${Helpers.apiPath}create/?callbackURL=${globalCbUrl}`;
      const globalCreateChecksum = Utils.checksumAPI(Helpers.url + globalCreatePath, sharedSecret, CHECKSUM_ALGORITHM);
      const globalCreateUrl = `${globalCreatePath}&checksum=${globalCreateChecksum}`;
      await request(Helpers.url).get(globalCreateUrl).expect(200);

      // Register scoped hook to meetingExtId
      const scopedCbUrl = HooksPostCatcher.encodeForUrl(scopedCallbackUrl);
      const scopedCreatePath = `${Helpers.port}${Helpers.apiPath}create/?callbackURL=${scopedCbUrl}&meetingID=${encodeURIComponent(meetingExtId)}`;
      const scopedCreateChecksum = Utils.checksumAPI(Helpers.url + scopedCreatePath, sharedSecret, CHECKSUM_ALGORITHM);
      const scopedCreateUrl = `${scopedCreatePath}&checksum=${scopedCreateChecksum}`;
      await request(Helpers.url).get(scopedCreateUrl).expect(200);

      scopedHookId = Hook.get().findByField('callbackURL', scopedCallbackUrl)?.id || null;
      globalHookId = Hook.get().findByField('callbackURL', globalCallbackUrl)?.id || null;
    });

    after((done) => {
      Helpers.stopHooksCatcher(scopedCatcher);
      Helpers.stopHooksCatcher(globalCatcher);
      const removals = [];

      if (scopedHookId) removals.push(Hook.get().removeSubscription(scopedHookId));
      if (globalHookId) removals.push(Hook.get().removeSubscription(globalHookId));
      if (removals.length > 0) {
        Promise.allSettled(removals).then(() => done()).catch(done);
      } else {
        done();
      }
    });

    it('should only receive events for its meeting', (done) => {
      let seenScopedEvents = 0;
      let seenGlobalEvents = 0;
      let finished = false;

      const maybeFinish = () => {
        if (!finished
          && seenScopedEvents == scopedEvents.length
          && seenGlobalEvents == (globalEvents.length + scopedEvents.length)) {
          finished = true;
          scopedCatcher.removeAllListeners('callback');
          globalCatcher.removeAllListeners('callback');
          done();
        }
      };

      const onScoped = ({ event }) => {
        try {
          const parsed = JSON.parse(event);
          const extId = parsed[0]?.data?.attributes?.meeting?.['external-meeting-id'];
          const eventName = parsed[0]?.data?.id;

          if (extId === meetingExtId) seenScopedEvents++;

          // If a global meeting leaks, throw
          if (extId && extId !== meetingExtId) {
            finished = true;
            done(new Error(`scoped hook received global meeting '${extId}'`));
          } else {
            if (eventName === "meeting-created") {
              // Send a scoped user joined event to the scoped meeting
              redisClient.publish(testChannel, JSON.stringify(scopedEvents[1]));
            }
            maybeFinish();
          }
        } catch (e) {
          finished = true;
          done(e);
        }
      };

      const onGlobal = ({ event }) => {
        try {
          const parsed = JSON.parse(event);
          const extId = parsed[0]?.data?.attributes?.meeting?.['external-meeting-id'];
          const intId = parsed[0]?.data?.attributes?.meeting?.['internal-meeting-id'];

          // Global hooks should receive all events
          if (((extId === globalExtId) && (intId === globalIntId))
            || ((extId === meetingExtId) && (intId === meetingIntId))) {
            seenGlobalEvents++;
          }

          maybeFinish();
        } catch (e) {
          finished = true;
          done(e);
        }
      };

      scopedCatcher.on('callback', onScoped);
      globalCatcher.on('callback', onGlobal);

      // Seed event for target meeting
      redisClient.publish(testChannel, JSON.stringify(scopedEvents[0]));
      // Send a global event for a different meeting - override extId and intId manually
      redisClient.publish(testChannel, JSON.stringify(globalEvents[0]));
    });
  });

  describe('hooks restored after a restart', () => {
    const cbUrl = 'http://127.0.0.1:3018/callback';
    const meetingId = 'restored-after-restart-meeting';
    let snapshot;

    beforeEach(() => {
      // By now the hooks of the other suites only live in memory (redis is
      // flushed before each test): keep them aside to put them back afterwards.
      snapshot = { ...Hook.get().localStorage };
    });

    afterEach(async () => {
      await removeHooksWithCallback(cbUrl);
      Hook.get().localStorage = snapshot;
    });

    it('should keep a meeting-scoped hook scoped to its meeting', async () => {
      await Hook.get().addSubscription({
        callbackURL: cbUrl,
        meetingID: meetingId,
        permanent: false,
        getRaw: false,
      });
      await restartHooksStore();

      const restored = Hook.get().findByField('callbackURL', cbUrl);
      if (restored == null) throw new Error('hook was not restored');
      if (restored.payload.externalMeetingID !== meetingId) {
        throw new Error(`hook lost its meeting scope. Payload: ${JSON.stringify(restored.payload)}`);
      }
      if (Hook.get().getAllGlobalHooks().some((hook) => hook.id === restored.id)) {
        throw new Error('meeting-scoped hook came back as a global hook');
      }
    });

    it('should keep the eventID filter', async () => {
      await Hook.get().addSubscription({
        callbackURL: cbUrl,
        eventID: 'Meeting-Created,user-joined',
        permanent: false,
        getRaw: false,
      });
      await restartHooksStore();

      const restored = Hook.get().findByField('callbackURL', cbUrl);
      if (restored == null) throw new Error('hook with an eventID filter was not restored');
      const eventID = restored.payload.eventID;
      if (!Array.isArray(eventID) || eventID.join() !== 'meeting-created,user-joined') {
        throw new Error(`eventID filter changed. Got: ${JSON.stringify(eventID)}`);
      }
    });

    it('should read an eventID filter saved as a comma separated list', async () => {
      const { hook } = await Hook.get().addSubscription({
        callbackURL: cbUrl,
        eventID: 'meeting-created',
        permanent: false,
        getRaw: false,
      });
      await redisClient.hSet(
        `${config.get('redis.keys.hookPrefix')}:${hook.id}`,
        'eventID',
        'meeting-created,user-joined',
      );
      await restartHooksStore();

      const eventID = Hook.get().findByField('callbackURL', cbUrl)?.payload?.eventID;
      if (!Array.isArray(eventID) || eventID.join() !== 'meeting-created,user-joined') {
        throw new Error(`eventID filter not read. Got: ${JSON.stringify(eventID)}`);
      }
    });

    it('should keep the secret and the originalMeetingID of a hook', async () => {
      await Hook.get().addSubscription({
        callbackURL: cbUrl,
        meetingID: meetingId,
        secret: 'restored-secret',
        originalMeetingID: 'restored-original-meeting-id',
        permanent: false,
        getRaw: false,
      });
      await restartHooksStore();

      const payload = Hook.get().findByField('callbackURL', cbUrl)?.payload;
      if (payload?.secret !== 'restored-secret'
        || payload?.originalMeetingID !== 'restored-original-meeting-id'
        || payload?.externalMeetingID !== meetingId) {
        throw new Error(`hook not restored as it was saved. Payload: ${JSON.stringify(payload)}`);
      }
    });

    it('should keep every hook registered with one callbackURL on several meetings', async () => {
      for (const meetingID of [meetingId, `${meetingId}-again`]) {
        await Hook.get().addSubscription({
          callbackURL: cbUrl,
          meetingID,
          permanent: false,
          getRaw: false,
        });
      }
      await restartHooksStore();

      const scopes = Hook.get().getAll()
        .filter((hook) => hook.payload.callbackURL === cbUrl)
        .map((hook) => hook.payload.externalMeetingID)
        .sort();
      if (scopes.join() !== [meetingId, `${meetingId}-again`].join()) {
        throw new Error(`expected both hooks back, got scopes: ${JSON.stringify(scopes)}`);
      }
    });

    it('should not write the secret of a hook to the logs', async () => {
      const secret = 'never-log-this-secret';
      const logged = [];
      const record = (...args) => { logged.push(inspect(args, { depth: 8 })); };
      // Record what the API and the hooks store would log
      const replaced = [API.logger, Hook.get().logger].flatMap((logger) => (
        ['trace', 'debug', 'info', 'warn', 'error'].map((level) => {
          const original = logger[level];
          logger[level] = record;

          return () => { logger[level] = original; };
        })
      ));

      try {
        // Request log and hook creation log, then the dump of a resync
        await createHookViaApi(cbUrl, `&meetingID=${meetingId}&secret=${secret}`);
        await restartHooksStore();
      } finally {
        replaced.forEach((putBack) => putBack());
      }

      if (!logged.some((line) => line.includes(cbUrl))) {
        throw new Error('the creation of the hook was not logged: nothing to check');
      }
      const leak = logged.find((line) => line.includes(secret));
      if (leak) throw new Error(`secret written to the logs: ${leak}`);
    });
  });

  describe('GET /hooks/create with one callbackURL on several meetings', () => {
    const cbUrl = 'http://127.0.0.1:3019/callback';
    const globalCbUrl = 'http://127.0.0.1:3020/callback';
    const firstMeeting = 'one-callback-first-meeting';
    const secondMeeting = 'one-callback-second-meeting';

    before(() => removeHooksWithCallback(cbUrl, globalCbUrl));
    after(() => removeHooksWithCallback(cbUrl, globalCbUrl));

    it('should register one hook per meeting', async () => {
      const first = await createHookViaApi(cbUrl, `&meetingID=${firstMeeting}`);
      const second = await createHookViaApi(cbUrl, `&meetingID=${secondMeeting}`);

      if (second.text.includes(responses.MESSAGE_KEYS.duplicateWarning)) {
        throw new Error(`hook for another meeting answered as a duplicate: ${second.text}`);
      }
      if (hookIdFrom(first) === hookIdFrom(second)) {
        throw new Error(`both meetings got the same hook: ${hookIdFrom(first)}`);
      }

      const scopes = Hook.get().getAll()
        .filter((hook) => hook.payload.callbackURL === cbUrl)
        .map((hook) => hook.payload.externalMeetingID)
        .sort();
      if (scopes.join() !== [firstMeeting, secondMeeting].join()) {
        throw new Error(`expected one hook per meeting, got scopes: ${JSON.stringify(scopes)}`);
      }
    });

    it('should still answer duplicateWarning for the same callbackURL and meeting', async () => {
      const first = await createHookViaApi(cbUrl, `&meetingID=${firstMeeting}`);
      const again = await createHookViaApi(cbUrl, `&meetingID=${firstMeeting}`);

      if (!again.text.includes(responses.MESSAGE_KEYS.duplicateWarning)) {
        throw new Error(`expected duplicateWarning, got: ${again.text}`);
      }
      if (hookIdFrom(first) !== hookIdFrom(again)) {
        throw new Error(`duplicate answered with another hook: ${hookIdFrom(first)} vs ${hookIdFrom(again)}`);
      }
    });

    it('should treat a global hook with that callbackURL as covering every meeting', async () => {
      const global = await createHookViaApi(globalCbUrl);
      const scoped = await createHookViaApi(globalCbUrl, `&meetingID=${firstMeeting}`);

      if (!scoped.text.includes(responses.MESSAGE_KEYS.duplicateWarning)) {
        throw new Error(`expected duplicateWarning, got: ${scoped.text}`);
      }
      if (hookIdFrom(global) !== hookIdFrom(scoped)) {
        throw new Error(`expected the global hook, got: ${hookIdFrom(scoped)}`);
      }
    });

    // A global hook next to a meeting hook with its callbackURL would deliver
    // the events of that meeting twice.
    it('should answer duplicateWarning for a global hook when a meeting uses that callbackURL', async () => {
      const scoped = await createHookViaApi(cbUrl, `&meetingID=${firstMeeting}`);
      const global = await createHookViaApi(cbUrl);

      if (!global.text.includes(responses.MESSAGE_KEYS.duplicateWarning)) {
        throw new Error(`expected duplicateWarning, got: ${global.text}`);
      }
      if (Hook.get().getAllGlobalHooks().some((hook) => hook.payload.callbackURL === cbUrl)) {
        throw new Error('a global hook was created next to the meeting hooks of its callbackURL');
      }
      if (!hookIdFrom(scoped)) throw new Error(`no hookID in: ${scoped.text}`);
    });
  });

  describe('several hooks scoped to one meeting', () => {
    const firstCbUrl = 'http://127.0.0.1:3021/callback';
    const secondCbUrl = 'http://127.0.0.1:3022/callback';
    const meetingExtId = 'several-hooks-one-meeting-ext-id';
    const meetingIntId = 'several-hooks-one-meeting-int-id';
    const meetingCreatedEvent = JSON.parse(JSON.stringify(Helpers.rawMessageMeetingCreated));
    meetingCreatedEvent.core.body.props.meetingProp.extId = meetingExtId;
    meetingCreatedEvent.core.body.props.meetingProp.intId = meetingIntId;
    let firstCatcher, secondCatcher;

    before(async () => {
      await removeHooksWithCallback(firstCbUrl, secondCbUrl);
      firstCatcher = await Helpers.createHooksCatcher(firstCbUrl);
      secondCatcher = await Helpers.createHooksCatcher(secondCbUrl);
      await createHookViaApi(firstCbUrl, `&meetingID=${meetingExtId}`);
      await createHookViaApi(secondCbUrl, `&meetingID=${meetingExtId}`);
    });

    after(async () => {
      Helpers.stopHooksCatcher(firstCatcher);
      Helpers.stopHooksCatcher(secondCatcher);
      await removeHooksWithCallback(firstCbUrl, secondCbUrl);
    });

    it('should deliver the events of the meeting to every one of them', async () => {
      const received = Promise.all([
        firstCallbackEvent(firstCatcher),
        firstCallbackEvent(secondCatcher),
      ]);
      redisClient.publish(testChannel, JSON.stringify(meetingCreatedEvent));

      const events = await within(received, 2000, 'not every hook of the meeting received its event');
      events.forEach((event) => {
        if (event?.data?.id !== 'meeting-created'
          || event?.data?.attributes?.meeting?.['external-meeting-id'] !== meetingExtId) {
          throw new Error(`unexpected event: ${JSON.stringify(event)}`);
        }
      });
    });

    it('should list them all when listing by meetingID', async () => {
      const res = await listHooksViaApi(`?meetingID=${meetingExtId}`);

      [firstCbUrl, secondCbUrl].forEach((cbUrl) => {
        if (!res.text.includes(`<![CDATA[${cbUrl}]]>`)) {
          throw new Error(`${cbUrl} missing when listing by meetingID. Body: ${res.text}`);
        }
      });
    });

    it('should list only global hooks for a meeting without hooks', async () => {
      const res = await listHooksViaApi('?meetingID=meeting-without-hooks');

      if (!res.text.includes('<returncode>SUCCESS</returncode>')) {
        throw new Error(`expected SUCCESS, got: ${res.text}`);
      }
      if (res.text.includes(firstCbUrl) || res.text.includes(secondCbUrl)) {
        throw new Error(`hooks of another meeting listed. Body: ${res.text}`);
      }
    });
  });

  describe('events filtered out by the eventID of a hook', () => {
    const cbUrl = 'http://127.0.0.1:3023/callback';

    before(() => removeHooksWithCallback(cbUrl));
    after(() => removeHooksWithCallback(cbUrl));

    it('should settle the dispatch instead of leaving it pending', async () => {
      const outModules = application.moduleManager.getOutputModules();
      const whWrapper = outModules.find((m) => m.name.includes(Object.keys(MOD_CONFIG)[0]));
      const { webhooks } = whWrapper._module;
      const { hook } = await Hook.get().addSubscription({
        callbackURL: cbUrl,
        eventID: 'meeting-ended',
        permanent: false,
        getRaw: false,
      });
      const filteredOutEvent = {
        data: {
          type: 'event',
          id: 'user-joined',
          attributes: {
            meeting: {
              'internal-meeting-id': 'filtered-event-int-id',
              'external-meeting-id': 'filtered-event-ext-id',
            },
          },
          event: { ts: Date.now() },
        },
      };

      // Fails by timeout when the promise is never settled: a queue worker
      // awaiting it would wait forever.
      await within(
        webhooks.dispatch(filteredOutEvent, hook),
        500,
        'dispatch() stays pending for an event the hook filters out',
      );
    });
  });

  describe('GET /hooks/create with an eventID list written with spaces', () => {
    const cbUrl = 'http://127.0.0.1:3026/callback';
    const blankCbUrl = 'http://127.0.0.1:3026/blank';

    before(() => removeHooksWithCallback(cbUrl, blankCbUrl));
    after(() => removeHooksWithCallback(cbUrl, blankCbUrl));

    it('should filter by the IDs without the spaces and without empty entries', async () => {
      await createHookViaApi(cbUrl, `&eventID=${encodeURIComponent('Meeting-Created, user-joined ,')}`);

      const eventID = Hook.get().findByField('callbackURL', cbUrl)?.payload?.eventID;
      if (!Array.isArray(eventID) || eventID.join() !== 'meeting-created,user-joined') {
        throw new Error(`eventID filter not cleaned up. Got: ${JSON.stringify(eventID)}`);
      }
    });

    it('should take a list with nothing in it for no filter', async () => {
      await createHookViaApi(blankCbUrl, `&eventID=${encodeURIComponent(' , ')}`);

      const hook = Hook.get().findByField('callbackURL', blankCbUrl);
      if (hook == null) throw new Error('hook was not registered');
      if (hook.payload.eventID != null) {
        throw new Error(`a blank eventID became a filter that matches nothing. Got: ${JSON.stringify(hook.payload.eventID)}`);
      }
    });
  });

  describe('checksum uniqueness', () => {
    let catcher;
    let hookId = null;
    let originalAuthMode = null;
    let outWebhooksImpl = null;

    before((done) => {
      Helpers.createHooksCatcher('http://127.0.0.1:3009/callback')
        .then((c) => {
          catcher = c;
          // Force auth mode to checksum for this test
          const outModules = application.moduleManager.getOutputModules();
          const whWrapper = outModules.find((m) => m.name.includes(Object.keys(MOD_CONFIG)[0]));
          outWebhooksImpl = whWrapper && whWrapper._module;
          originalAuthMode = outWebhooksImpl?.webhooks?.config?.server?.auth2_0;

          if (outWebhooksImpl?.webhooks?.config?.server) {
            outWebhooksImpl.webhooks.config.server.auth2_0 = false;
          }

          return Hook.get().addSubscription({
            callbackURL: 'http://127.0.0.1:3009/callback',
            permanent: false,
            getRaw: false,
          });
        })
        .then(({ id, hook }) => {
          hookId = id || (hook && hook.id) || null;
          done();
        })
        .catch(done);
    });

    after((done) => {
      Helpers.stopHooksCatcher(catcher);
      try {
        // Restore original auth mode
        if (outWebhooksImpl?.webhooks?.config?.server && originalAuthMode !== null) {
          outWebhooksImpl.webhooks.config.server.auth2_0 = originalAuthMode;
        }
      } catch (e) {
        done(e);
      }

      if (hookId != null) {
        Hook.get().removeSubscription(hookId)
          .then(() => { done(); })
          .catch(done);
      } else {
        done();
      }
    });

    it('should vary checksum per different events', (done) => {
      const checksums = [];

      const collectChecksums = ({ url = '' }) => {
        try {
          const qIndex = url.indexOf('?');
          const query = qIndex >= 0 ? url.substring(qIndex + 1) : '';
          const params = new URLSearchParams(query);
          const checksum = params.get('checksum');

          if (checksum) checksums.push(checksum);

          if (checksums.length === 2) {
            if (checksums[0] !== checksums[1]) {
              done();
            } else {
              done(new Error(`checksum should differ across events, but was the same: ${checksums[0]}`));
            }
          }
        } catch (error) {
          done(error);
        }
      };

      catcher.on('callback:request', collectChecksums);

      redisClient.publish(testChannel, JSON.stringify(Helpers.rawMessage));
      redisClient.publish(testChannel, JSON.stringify(Helpers.rawMessageUserJoined));
    });
  });
}

export const MOD_CONFIG = {
  '../out/webhooks/index.js': {
    enabled: WEBHOOKS_SUITE || ALL_TESTS,
    config: {
      queueSize: 10,
      permanentURLs: [
        { url: Helpers.rawCatcherURL, getRaw: true },
        { url: Helpers.mappedCatcherURL, getRaw: false },
      ],
    },
  },
};
