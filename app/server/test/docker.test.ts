import assert from 'node:assert/strict';
import { test } from 'node:test';
// ------------------------------------------------------------------------------------------------------------------
// Public interface fixed by these tests (ticket #50). Everything else is up to the implementation.
//
// app/server/src/docker.ts
//   export interface DockerRequest { method: string; path: string; body?: unknown }
//     method: upper-case HTTP method ('GET' | 'POST' | 'DELETE').
//     path:   Docker Engine API path including the query string, e.g. '/containers/adguardhome/json' or
//             '/images/create?fromImage=adguard%2Fadguardhome&tag=latest'. An API version prefix ('/v1.41/…') is
//             allowed, path segments and query values may be percent-encoded (the fake decodes them, query parameter
//             order does not matter).
//     body:   a JSON-serialisable value (plain object) that the transport sends as application/json; absent when the
//             request has no body. (The fake also accepts a JSON string.)
//   export interface DockerResponse { status: number; body: string }
//     status: the HTTP status. body: the complete response text ('' for 204/304). For the pull endpoint
//     (POST /images/create) the body is the whole newline-delimited JSON progress stream, read to its end by the
//     transport; DockerClient parses it (an entry with `error` / `errorDetail.message` is a failure even with 200).
//     Docker API errors answer a JSON body `{ "message": "…" }`.
//   export type DockerTransport = (req: DockerRequest) => Promise<DockerResponse>;
//     Transport failures reject with a Node system error, i.e. an Error with `code` 'ENOENT' | 'EACCES' |
//     'ECONNREFUSED' (what node:http throws for a missing socket, missing permission or a refused TCP connection).
//   export class DockerClient {
//     constructor(host: string, options?: { transport?: DockerTransport });
//       host: the DOCKER_HOST value (unix:///path or tcp://host:port); used by the default transport (node:http over
//       the unix socket or plain TCP) and in error messages. The constructor does no I/O.
//   }
//   export function updateContainer(
//     docker: DockerClient,
//     name: string,
//     opts?: { now?: () => number; hostname?: string },
//   ): Promise<unknown>;
//     now:      clock in ms (default Date.now), used for the temporary name `<name>-old-<timestamp>`
//               (the tests only require /^<name>-old-[A-Za-z0-9_.-]+$/, a valid Docker container name).
//     hostname: the dashboard's own hostname (default os.hostname()). The target is refused (rejects before any stop)
//               when its container Id equals or starts with it.
//     Requests, in this order: GET /containers/{name}/json, GET /images/{container.Image}/json,
//       POST /images/create?fromImage=<repo>&tag=<tag> (no body), GET /images/{reference}/json,
//       POST /containers/{old}/stop, POST /containers/{old}/rename?name=<name>-old-<timestamp>,
//       POST /containers/create?name=<name> (body: Config fields + HostConfig + NetworkingConfig.EndpointsConfig),
//       POST /networks/{network}/connect (body { Container, EndpointConfig: { Aliases, IPAMConfig, … } }) for every
//       further network, POST /containers/{new}/start, DELETE /containers/{old} (never v=true).
//       Containers may be addressed by id or (current) name, networks by name or id. Additional GET requests (e.g.
//       /_ping, /version) are tolerated; additional mutating requests are not.
//     Rejects with an Error whose message is:
//       transport error ENOENT/EACCES/ECONNREFUSED  -> starts with `Cannot reach Docker at <host>: ` followed by a
//                                                      reason; for EACCES the message also mentions `group_add`.
//       404 on the container inspect                -> contains `Container "<name>" not found`.
//       any other Docker API error status           -> contains Docker's `message`.
//       pull stream entry with `error`              -> contains that error text (nothing stopped).
//       pulled image id equals the current one      -> exactly `Image is already up to date` (nothing stopped).
//       Config.Image pinned by digest (@sha256:)    -> mentions "digest" (no pull, nothing stopped).
// ------------------------------------------------------------------------------------------------------------------
import { DockerClient, updateContainer } from '../src/docker.ts';

const DOCKER_HOST = 'unix:///var/run/docker.sock';
const NAME = 'adguardhome';
const REF = 'adguard/adguardhome:latest';
const DASHBOARD_HOSTNAME = 'c0ffee5ca1ab';
const T0 = Date.UTC(2026, 11, 11, 10, 0, 0);

const OLD_ID = `4f1c9e2d7a6b${'3c'.repeat(26)}`;
const NEW_ID = `b7e2a9c4d1f0${'5e'.repeat(26)}`;
const OLD_IMAGE_ID = `sha256:${'a1'.repeat(32)}`;
const NEW_IMAGE_ID = `sha256:${'b2'.repeat(32)}`;
const ANON_VOLUME = `9d3b7f${'e4'.repeat(29)}`;
const NET_LAN_ID = `1a2b3c${'d5'.repeat(29)}`;
const NET_PROXY_ID = `7f8e9d${'c6'.repeat(29)}`;

// ---------------------------------------------------------------- realistic Engine API payloads

const IMAGE_ENV = ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'];
const IMAGE_CMD = ['--no-check-update', '-c', '/opt/adguardhome/conf/AdGuardHome.yaml', '-w', '/opt/adguardhome/work'];
const IMAGE_ENTRYPOINT = ['/opt/adguardhome/AdGuardHome'];
const IMAGE_EXPOSED = {
  '3000/tcp': {},
  '443/tcp': {},
  '443/udp': {},
  '53/tcp': {},
  '53/udp': {},
  '67/udp': {},
  '68/udp': {},
  '80/tcp': {},
  '853/tcp': {},
  '853/udp': {},
};
const IMAGE_VOLUMES = { '/opt/adguardhome/conf': {}, '/opt/adguardhome/work': {} };

function imageLabels(version: string) {
  return {
    maintainer: 'AdGuard Team <devteam@adguard.com>',
    'org.opencontainers.image.created': '2026-11-20T12:00:00Z',
    'org.opencontainers.image.source': 'https://github.com/AdguardTeam/AdGuardHome',
    'org.opencontainers.image.title': 'AdGuard Home',
    'org.opencontainers.image.version': version,
  };
}

function imageInspect(id: string, version: string, tags: string[]) {
  return {
    Id: id,
    RepoTags: tags,
    RepoDigests: [`adguard/adguardhome@sha256:${id.slice(7, 15)}${'0'.repeat(56)}`],
    Created: '2026-11-20T12:00:00.000000000Z',
    Architecture: 'amd64',
    Os: 'linux',
    Config: {
      Env: [...IMAGE_ENV],
      Cmd: [...IMAGE_CMD],
      Entrypoint: [...IMAGE_ENTRYPOINT],
      WorkingDir: '/opt/adguardhome/work',
      User: '',
      ExposedPorts: structuredClone(IMAGE_EXPOSED),
      Volumes: structuredClone(IMAGE_VOLUMES),
      Labels: imageLabels(version),
      OnBuild: null,
    },
  };
}

const COMPOSE_LABELS = {
  'com.docker.compose.config-hash': '5c1f0e7a9b3d2c4e6f8a0b1c3d5e7f9a1b3c5d7e9f0a2b4c6d8e0f1a3b5c7d9e',
  'com.docker.compose.container-number': '1',
  'com.docker.compose.depends_on': '',
  'com.docker.compose.image': OLD_IMAGE_ID,
  'com.docker.compose.oneoff': 'False',
  'com.docker.compose.project': 'dns',
  'com.docker.compose.project.config_files': '/srv/dns/compose.yaml',
  'com.docker.compose.project.working_dir': '/srv/dns',
  'com.docker.compose.service': 'adguardhome',
  'com.docker.compose.version': '2.29.7',
};
/** Labels the user set (compose labels plus one of their own); the image labels are not among them. */
const USER_LABELS = { ...COMPOSE_LABELS, 'com.example.role': 'dns-primary' };

const HOST_CONFIG = {
  Binds: ['/srv/dns/adguard/conf:/opt/adguardhome/conf:rw'],
  ContainerIDFile: '',
  LogConfig: { Type: 'json-file', Config: { 'max-size': '10m' } },
  NetworkMode: 'agh_lan',
  PortBindings: {
    '53/tcp': [{ HostIp: '', HostPort: '53' }],
    '53/udp': [{ HostIp: '', HostPort: '53' }],
    '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: '3000' }],
  },
  RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 },
  AutoRemove: false,
  VolumeDriver: '',
  VolumesFrom: null,
  CapAdd: ['NET_ADMIN', 'NET_BIND_SERVICE'],
  CapDrop: null,
  CgroupnsMode: 'private',
  Dns: ['9.9.9.9', '149.112.112.112'],
  DnsOptions: [],
  DnsSearch: [],
  ExtraHosts: ['router.lan:192.168.1.1'],
  GroupAdd: null,
  IpcMode: 'private',
  Privileged: false,
  PublishAllPorts: false,
  ReadonlyRootfs: false,
  SecurityOpt: null,
  UTSMode: '',
  UsernsMode: '',
  ShmSize: 67108864,
  Runtime: 'runc',
  Isolation: '',
  Memory: 0,
  NanoCpus: 0,
  Devices: [],
  Ulimits: [{ Name: 'nofile', Soft: 65535, Hard: 65535 }],
  Mounts: [{ Type: 'volume', Source: 'dns_agh_data', Target: '/opt/adguardhome/data', VolumeOptions: {} }],
  MaskedPaths: ['/proc/asound', '/proc/acpi'],
  ReadonlyPaths: ['/proc/bus', '/proc/fs'],
  Init: false,
};

const MOUNTS = [
  { Type: 'bind', Source: '/srv/dns/adguard/conf', Destination: '/opt/adguardhome/conf', Mode: 'rw', RW: true, Propagation: 'rprivate' },
  {
    Type: 'volume',
    Name: 'dns_agh_data',
    Source: '/var/lib/docker/volumes/dns_agh_data/_data',
    Destination: '/opt/adguardhome/data',
    Driver: 'local',
    Mode: 'z',
    RW: true,
    Propagation: '',
  },
  {
    Type: 'volume',
    Name: ANON_VOLUME,
    Source: `/var/lib/docker/volumes/${ANON_VOLUME}/_data`,
    Destination: '/opt/adguardhome/work',
    Driver: 'local',
    Mode: '',
    RW: true,
    Propagation: '',
  },
];

function endpoint(networkId: string, ip: string, aliases: string[], ipam: Record<string, string> | null, ip6 = '') {
  return {
    IPAMConfig: ipam,
    Links: null,
    Aliases: aliases,
    MacAddress: '02:42:ac:14:00:35',
    DriverOpts: null,
    NetworkID: networkId,
    EndpointID: `e${'0'.repeat(63)}`,
    Gateway: ip.replace(/\.\d+$/, '.1'),
    IPAddress: ip,
    IPPrefixLen: 16,
    IPv6Gateway: '',
    GlobalIPv6Address: ip6,
    GlobalIPv6PrefixLen: ip6 ? 64 : 0,
    DNSNames: [...aliases, OLD_ID.slice(0, 12)],
  };
}

const LAN_ENDPOINT = endpoint(NET_LAN_ID, '172.20.0.53', ['adguardhome', 'dns'], { IPv4Address: '172.20.0.53' });
const PROXY_ENDPOINT = endpoint(
  NET_PROXY_ID,
  '172.21.0.53',
  ['adguardhome', 'resolver'],
  { IPv4Address: '172.21.0.53', IPv6Address: 'fd00:dead:beef::53' },
  'fd00:dead:beef::53',
);

/** `docker container inspect` of a Compose-created AdGuard Home container on two networks. */
function containerInspect(over: { image?: string; config?: Record<string, unknown>; networks?: Record<string, unknown> } = {}) {
  return {
    Id: OLD_ID,
    Created: '2026-11-21T08:00:00.000000000Z',
    Path: '/opt/adguardhome/AdGuardHome',
    Args: [...IMAGE_CMD],
    State: { Status: 'running', Running: true, Paused: false, Restarting: false, Pid: 4242, ExitCode: 0 },
    Image: OLD_IMAGE_ID,
    Name: `/${NAME}`,
    RestartCount: 0,
    Driver: 'overlay2',
    Platform: 'linux',
    HostConfig: structuredClone(HOST_CONFIG),
    Mounts: structuredClone(MOUNTS),
    Config: {
      Hostname: OLD_ID.slice(0, 12),
      Domainname: '',
      User: '',
      AttachStdin: false,
      AttachStdout: true,
      AttachStderr: true,
      ExposedPorts: structuredClone(IMAGE_EXPOSED),
      Tty: false,
      OpenStdin: false,
      StdinOnce: false,
      Env: ['TZ=Europe/Berlin', ...IMAGE_ENV],
      Cmd: [...IMAGE_CMD],
      Image: over.image ?? REF,
      Volumes: structuredClone(IMAGE_VOLUMES),
      WorkingDir: '/opt/adguardhome/work',
      Entrypoint: [...IMAGE_ENTRYPOINT],
      OnBuild: null,
      Labels: { ...imageLabels('v0.107.59'), ...USER_LABELS },
      ...over.config,
    },
    NetworkSettings: {
      Bridge: '',
      SandboxID: `s${'1'.repeat(63)}`,
      Ports: {},
      Networks: over.networks ?? { agh_lan: structuredClone(LAN_ENDPOINT), proxy: structuredClone(PROXY_ENDPOINT) },
    },
  };
}

// ---------------------------------------------------------------- fake Docker Engine (recording transport)

type Json = Record<string, any>;

interface Call {
  method: string;
  /** Decoded path without version prefix and query. */
  path: string;
  query: URLSearchParams;
  body: any;
  /** Normalised operation, e.g. 'stop:old', 'create:adguardhome', 'connect:proxy:new'. */
  op: string;
}

interface FakeOptions {
  /** Container inspect of the target; default containerInspect(). */
  container?: Json;
  /** What the registry serves per normalised reference (repo:tag); default REF -> NEW_IMAGE_ID. */
  registry?: Record<string, string>;
  /** Pull answers 200 with a stream that ends in this error entry. */
  pullError?: string;
  createFails?: { status: number; message: string };
  startFails?: { status: number; message: string };
  /** Docker answers an error status for these operations (keyed by op, e.g. 'stop:old'); nothing happens. */
  fail?: Record<string, { status: number; message: string }>;
  /**
   * The operation (keyed by op) is carried out by Docker, but the answer is lost: the transport rejects with a Node
   * system error of this code (e.g. a timeout or a reset connection).
   */
  dropAnswer?: Record<string, { code: string; message: string }>;
}

/** Adds ':latest' to a reference without tag (the part after the last '/' has no ':'). */
function normaliseRef(ref: string): string {
  const last = ref.slice(ref.lastIndexOf('/') + 1);
  return last.includes(':') ? ref : `${ref}:latest`;
}

function fakeDocker(opts: FakeOptions = {}) {
  const calls: Call[] = [];
  const containers: Json[] = [structuredClone(opts.container ?? containerInspect())];
  const roles = new Map<string, string>([[containers[0].Id, 'old']]);
  const oldRef = containers[0].Config.Image as string;
  const images = new Map<string, Json>([[OLD_IMAGE_ID, imageInspect(OLD_IMAGE_ID, 'v0.107.59', [normaliseRef(oldRef)])]]);
  const imageRoles = new Map<string, string>([[OLD_IMAGE_ID, 'old']]);
  const tags = new Map<string, string>([[normaliseRef(oldRef), OLD_IMAGE_ID]]);
  const registry = opts.registry ?? { [normaliseRef(REF)]: NEW_IMAGE_ID };
  const networks = [
    { Id: NET_LAN_ID, Name: 'agh_lan' },
    { Id: NET_PROXY_ID, Name: 'proxy' },
    { Id: `b${'0'.repeat(63)}`, Name: 'bridge' },
  ];
  /** Network connections made after creation: [network name, container id, EndpointConfig]. */
  const connects: Array<{ network: string; containerId: string; endpoint: Json }> = [];

  const ok = (status: number, body: unknown = '') => ({ status, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const fail = (status: number, message: string) => ok(status, { message });

  function findContainer(ref: string): Json | undefined {
    return (
      containers.find((c) => c.Id === ref) ??
      containers.find((c) => c.Name === `/${ref}`) ??
      (ref.length >= 4 ? containers.filter((c) => c.Id.startsWith(ref)).at(0) : undefined)
    );
  }

  function findImage(ref: string): Json | undefined {
    if (ref.startsWith('sha256:')) return images.get(ref);
    const id = tags.get(normaliseRef(ref));
    return id ? images.get(id) : undefined;
  }

  const role = (c: Json) => roles.get(c.Id) ?? '?';

  async function transport(req: { method: string; path: string; body?: unknown }) {
    const res = await handle(req);
    const drop = opts.dropAnswer?.[calls[calls.length - 1].op];
    if (drop) throw Object.assign(new Error(drop.message), { code: drop.code, errno: -1, syscall: 'read' });
    return res;
  }

  async function handle(req: { method: string; path: string; body?: unknown }) {
    const method = req.method.toUpperCase();
    const url = new URL(req.path, 'http://docker');
    const path = decodeURIComponent(url.pathname).replace(/^\/v\d+(\.\d+)?(?=\/)/, '');
    const body = typeof req.body === 'string' && req.body !== '' ? JSON.parse(req.body) : req.body;
    const call: Call = { method, path, query: url.searchParams, body, op: `${method} ${path}` };
    calls.push(call);

    if (method === 'GET' && (path === '/_ping' || path === '/version' || path === '/info')) {
      call.op = `meta:${path}`;
      return path === '/_ping' ? ok(200, 'OK') : ok(200, { ApiVersion: '1.47', Version: '27.3.1' });
    }

    let m: RegExpMatchArray | null;
    if (method === 'POST' && path === '/images/create') {
      const fromImage = url.searchParams.get('fromImage') ?? '';
      const tag = url.searchParams.get('tag') ?? '';
      call.op = `pull:${fromImage}|${tag}`;
      const ref = tag ? `${fromImage}:${tag}` : normaliseRef(fromImage);
      const lines: unknown[] = [{ status: `Pulling from ${fromImage}`, id: tag || 'latest' }];
      if (opts.pullError) {
        lines.push({ status: 'Pulling fs layer', progressDetail: {}, id: '3f4e5d6c7b8a' });
        lines.push({ errorDetail: { message: opts.pullError }, error: opts.pullError });
        return ok(200, lines.map((l) => JSON.stringify(l)).join('\r\n') + '\r\n');
      }
      const id = registry[ref];
      if (!id) return fail(404, `pull access denied for ${fromImage}, repository does not exist or may require 'docker login'`);
      if (id === tags.get(ref)) {
        lines.push({ status: `Digest: sha256:${'f'.repeat(64)}` }, { status: `Status: Image is up to date for ${ref}` });
      } else {
        if (!images.has(id)) {
          images.set(id, imageInspect(id, 'v0.107.61', [ref]));
          imageRoles.set(id, 'new');
        }
        tags.set(ref, id);
        lines.push(
          { status: 'Pulling fs layer', progressDetail: {}, id: '3f4e5d6c7b8a' },
          { status: 'Downloading', progressDetail: { current: 1024, total: 4096 }, progress: '[====>   ]', id: '3f4e5d6c7b8a' },
          { status: 'Pull complete', progressDetail: {}, id: '3f4e5d6c7b8a' },
          { status: `Digest: sha256:${'f'.repeat(64)}` },
          { status: `Status: Downloaded newer image for ${ref}` },
        );
      }
      return ok(200, lines.map((l) => JSON.stringify(l)).join('\r\n') + '\r\n');
    }

    if (method === 'GET' && (m = path.match(/^\/images\/(.+)\/json$/))) {
      const img = findImage(m[1]);
      call.op = `inspect-image:${img ? imageRoles.get(img.Id) : '?'}`;
      return img ? ok(200, img) : fail(404, `No such image: ${m[1]}`);
    }

    if (method === 'POST' && path === '/containers/create') {
      const name = url.searchParams.get('name') ?? '';
      call.op = `create:${name}`;
      if (opts.createFails) return fail(opts.createFails.status, opts.createFails.message);
      const clash = containers.find((c) => c.Name === `/${name}`);
      if (clash) return fail(409, `Conflict. The container name "/${name}" is already in use by container "${clash.Id}". You have to remove (or rename) that container to be able to reuse that name.`);
      const img = findImage(String(body?.Image ?? ''));
      if (!img) return fail(404, `No such image: ${body?.Image}`);
      const created = {
        Id: NEW_ID,
        Name: `/${name}`,
        Image: img.Id,
        State: { Status: 'created', Running: false },
        Config: body,
        HostConfig: body?.HostConfig,
        NetworkSettings: { Networks: structuredClone(body?.NetworkingConfig?.EndpointsConfig ?? {}) },
      };
      containers.push(created);
      roles.set(NEW_ID, 'new');
      return ok(201, { Id: NEW_ID, Warnings: [] });
    }

    if (method === 'POST' && (m = path.match(/^\/networks\/([^/]+)\/connect$/))) {
      const net = networks.find((n) => n.Id === m![1] || n.Name === m![1]);
      const target = findContainer(String(body?.Container ?? ''));
      call.op = `connect:${net?.Name ?? '?'}:${target ? role(target) : '?'}`;
      if (!net) return fail(404, `network ${m[1]} not found`);
      if (!target) return fail(404, `No such container: ${body?.Container}`);
      connects.push({ network: net.Name, containerId: target.Id, endpoint: body?.EndpointConfig ?? {} });
      target.NetworkSettings.Networks[net.Name] = body?.EndpointConfig ?? {};
      return ok(200);
    }

    if ((m = path.match(/^\/containers\/([^/]+)(\/[a-z]+)?$/))) {
      const c = findContainer(m[1]);
      const action = m[2] ?? '';
      const r = c ? role(c) : '?';
      /** Injected Docker error for the current operation (opts.fail). */
      const injected = () => {
        const f = opts.fail?.[call.op];
        return f ? fail(f.status, f.message) : undefined;
      };
      if (method === 'GET' && action === '/json') {
        call.op = `inspect:${r}`;
        return c ? ok(200, c) : fail(404, `No such container: ${m[1]}`);
      }
      if (method === 'POST' && action === '/stop') {
        call.op = `stop:${r}`;
        if (!c) return fail(404, `No such container: ${m[1]}`);
        const f = injected();
        if (f) return f;
        if (!c.State.Running) return ok(304);
        c.State = { ...c.State, Status: 'exited', Running: false };
        return ok(204);
      }
      if (method === 'POST' && action === '/rename') {
        const to = url.searchParams.get('name') ?? '';
        call.op = `rename:${r}->${to.startsWith(`${NAME}-old-`) ? `${NAME}-old-*` : to}`;
        if (!c) return fail(404, `No such container: ${m[1]}`);
        const f = injected();
        if (f) return f;
        const clash = containers.find((x) => x.Name === `/${to}` && x !== c);
        if (clash) return fail(409, `Conflict. The container name "/${to}" is already in use by container "${clash.Id}".`);
        c.Name = `/${to}`;
        return ok(204);
      }
      if (method === 'POST' && action === '/start') {
        call.op = `start:${r}`;
        if (!c) return fail(404, `No such container: ${m[1]}`);
        if (r === 'new' && opts.startFails) return fail(opts.startFails.status, opts.startFails.message);
        const f = injected();
        if (f) return f;
        if (c.State.Running) return ok(304);
        c.State = { ...c.State, Status: 'running', Running: true };
        return ok(204);
      }
      if (method === 'DELETE' && action === '') {
        call.op = `remove:${r}`;
        if (!c) return fail(404, `No such container: ${m[1]}`);
        const f = injected();
        if (f) return f;
        const force =['1', 'true'].includes(url.searchParams.get('force') ?? '');
        if (c.State.Running && !force) return fail(409, `You cannot remove a running container ${c.Id}. Stop the container before attempting removal or force remove`);
        containers.splice(containers.indexOf(c), 1);
        return ok(204);
      }
    }
    call.op = `unexpected:${method} ${path}`;
    return fail(500, `fake docker: unexpected request ${method} ${req.path}`);
  }

  return {
    transport,
    calls,
    containers,
    connects,
    client: (host = DOCKER_HOST) => new DockerClient(host, { transport }),
    /** All operations except GET requests that the AC does not name (ping, version, repeated inspects). */
    mutations: () => calls.filter((c) => c.method !== 'GET').map((c) => c.op),
    ops: () => calls.map((c) => c.op),
    find: (name: string) => containers.find((c) => c.Name === `/${name}`),
    createCall: () => calls.find((c) => c.op.startsWith('create:')),
  };
}

type Fake = ReturnType<typeof fakeDocker>;

const run = (fake: Fake, opts: { now?: () => number; hostname?: string } = {}) =>
  updateContainer(fake.client(), NAME, { now: () => T0, hostname: DASHBOARD_HOSTNAME, ...opts });

/** Asserts that the call log never contains a destructive operation. */
function assertUntouched(fake: Fake) {
  const destructive = fake.ops().filter((op) => /^(stop|rename|create|connect|start|remove):/.test(op));
  assert.deepEqual(destructive, [], `no stop, rename, create, connect, start or remove expected, got ${JSON.stringify(fake.ops())}`);
  const c = fake.find(NAME);
  assert.ok(c, 'the container keeps its name');
  assert.equal(c.Id, OLD_ID);
  assert.equal(c.State.Running, true, 'the container keeps running');
}

/** Rejection with a message that contains `needle` (or matches the RegExp). */
async function rejectsWith(promise: Promise<unknown>, needle: string | RegExp): Promise<string> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assert.ok(caught !== undefined, `expected a rejection with ${String(needle)}`);
  assert.ok(caught instanceof Error, `expected an Error, got ${String(caught)}`);
  if (typeof needle === 'string') assert.ok(caught.message.includes(needle), `message should contain "${needle}": ${caught.message}`);
  else assert.match(caught.message, needle);
  return caught.message;
}

/** (source, destination) of every volume or bind in HostConfig.Binds and HostConfig.Mounts. */
function attachments(hc: Json): string[] {
  const out: string[] = [];
  for (const b of (hc.Binds ?? []) as string[]) {
    const [src, dst] = b.split(':');
    out.push(`${src} -> ${dst}`);
  }
  for (const m of (hc.Mounts ?? []) as Json[]) out.push(`${m.Source} -> ${m.Target}`);
  return out.sort();
}

// ---------------------------------------------------------------- AC-4

test('AC-4: inspect, inspect old image, pull, inspect new image, stop, rename, create, connect, start, remove old in this order', async () => {
  const fake = fakeDocker();
  await run(fake);

  assert.deepEqual(fake.mutations(), [
    'pull:adguard/adguardhome|latest',
    'stop:old',
    `rename:old->${NAME}-old-*`,
    `create:${NAME}`,
    'connect:proxy:new',
    'start:new',
    'remove:old',
  ]);

  // The three inspections happen first, in the order of the ticket, around the pull.
  const ops = fake.ops().filter((op) => !op.startsWith('meta:'));
  const at = (op: string) => {
    const i = ops.indexOf(op);
    assert.ok(i >= 0, `${op} missing in ${JSON.stringify(ops)}`);
    return i;
  };
  assert.ok(at('inspect:old') < at('inspect-image:old'), 'container inspect before old image inspect');
  assert.ok(at('inspect-image:old') < at('pull:adguard/adguardhome|latest'), 'old image inspect before pull');
  assert.ok(at('pull:adguard/adguardhome|latest') < at('inspect-image:new'), 'new image inspect after pull');
  assert.ok(at('inspect-image:new') < at('stop:old'), 'new image inspect before stop');
  assert.equal(ops[0], 'inspect:old', 'the first Engine call (besides ping/version) inspects the container');

  // Rename uses a valid Docker name <name>-old-<timestamp>; the old container is removed without its volumes.
  const rename = fake.calls.find((c) => c.op.startsWith('rename:old->'));
  assert.match(rename?.query.get('name') ?? '', new RegExp(`^${NAME}-old-[A-Za-z0-9_.-]+$`));
  const remove = fake.calls.find((c) => c.op === 'remove:old');
  assert.ok(!['1', 'true'].includes(remove?.query.get('v') ?? ''), 'the old container is removed without v=true');
  const pull = fake.calls.find((c) => c.op.startsWith('pull:'));
  assert.ok(pull?.body === undefined || pull.body === null || pull.body === '', 'the pull request has no body');

  // End state: one container named adguardhome, running the new image; the old one is gone.
  assert.equal(fake.containers.length, 1);
  const current = fake.find(NAME);
  assert.equal(current?.Id, NEW_ID);
  assert.equal(current?.Image, NEW_IMAGE_ID);
  assert.equal(current?.State.Running, true);
});

for (const [reference, fromImage, tag] of [
  ['adguard/adguardhome:edge', 'adguard/adguardhome', 'edge'],
  ['registry:5000/agh:edge', 'registry:5000/agh', 'edge'],
  ['adguard/adguardhome', 'adguard/adguardhome', 'latest'],
  ['registry:5000/agh', 'registry:5000/agh', 'latest'],
]) {
  test(`AC-4: the reference ${reference} is pulled as fromImage=${fromImage} tag=${tag} and the new container uses it`, async () => {
    const fake = fakeDocker({
      container: containerInspect({ image: reference }),
      registry: { [`${fromImage}:${tag}`]: NEW_IMAGE_ID },
    });
    await run(fake);

    const pulls = fake.calls.filter((c) => c.op.startsWith('pull:'));
    assert.equal(pulls.length, 1);
    assert.equal(pulls[0].query.get('fromImage'), fromImage);
    assert.equal(pulls[0].query.get('tag'), tag);
    const image = fake.createCall()?.body?.Image;
    assert.ok(
      image === reference || image === `${fromImage}:${tag}`,
      `create must use the image reference ${reference}, got ${JSON.stringify(image)}`,
    );
    assert.equal(fake.find(NAME)?.Image, NEW_IMAGE_ID);
    assert.deepEqual(fake.mutations().at(-1), 'remove:old');
  });
}

// ---------------------------------------------------------------- AC-5

test('AC-5: the create body keeps HostConfig, the first network with aliases and IPAM, and re-attaches the anonymous volume by name', async () => {
  const fake = fakeDocker();
  await run(fake);
  const body = fake.createCall()?.body as Json;
  assert.ok(body, 'create was called with a body');

  assert.equal(body.Image, REF);

  // HostConfig unchanged, except that the anonymous volume is re-attached by name at its destination.
  const hc = body.HostConfig as Json;
  assert.ok(hc, 'HostConfig present');
  for (const [key, value] of Object.entries(HOST_CONFIG)) {
    if (key === 'Binds' || key === 'Mounts') continue;
    assert.deepEqual(hc[key], value, `HostConfig.${key} unchanged`);
  }
  for (const bind of HOST_CONFIG.Binds) assert.ok((hc.Binds ?? []).includes(bind), `bind ${bind} kept`);
  for (const mount of HOST_CONFIG.Mounts) {
    assert.ok((hc.Mounts ?? []).some((m: Json) => JSON.stringify(m) === JSON.stringify(mount)), `mount ${mount.Source} kept unchanged`);
  }
  assert.deepEqual(
    attachments(hc),
    [
      `${ANON_VOLUME} -> /opt/adguardhome/work`,
      'dns_agh_data -> /opt/adguardhome/data',
      '/srv/dns/adguard/conf -> /opt/adguardhome/conf',
    ].sort(),
    'exactly the old binds and mounts plus the anonymous volume (by name, same destination)',
  );

  // First network in NetworkingConfig with its aliases and static address; the second one by connect.
  const endpoints = body.NetworkingConfig?.EndpointsConfig as Json;
  assert.deepEqual(Object.keys(endpoints ?? {}), ['agh_lan']);
  assert.deepEqual(endpoints.agh_lan.Aliases, ['adguardhome', 'dns']);
  assert.deepEqual(endpoints.agh_lan.IPAMConfig, { IPv4Address: '172.20.0.53' });

  assert.equal(fake.connects.length, 1);
  assert.equal(fake.connects[0].network, 'proxy');
  assert.equal(fake.connects[0].containerId, NEW_ID);
  assert.deepEqual(fake.connects[0].endpoint.Aliases, ['adguardhome', 'resolver']);
  assert.deepEqual(fake.connects[0].endpoint.IPAMConfig, { IPv4Address: '172.21.0.53', IPv6Address: 'fd00:dead:beef::53' });
});

test('AC-5: Config values equal to the old image defaults are dropped, user-set env and labels (incl. Compose) are kept', async () => {
  const fake = fakeDocker();
  await run(fake);
  const body = fake.createCall()?.body as Json;
  assert.ok(body, 'create was called with a body');

  assert.deepEqual(body.Env, ['TZ=Europe/Berlin'], 'only the user-set env entry; PATH comes from the new image');
  assert.deepEqual(
    body.Labels,
    // R-9: the com.docker.compose.image label held the old image id, so it now holds the new one.
    { ...USER_LABELS, 'com.docker.compose.image': NEW_IMAGE_ID },
    'Compose and user labels kept, image labels (e.g. the old version) dropped',
  );
  for (const key of ['Cmd', 'Entrypoint', 'ExposedPorts', 'Volumes', 'WorkingDir', 'User']) {
    assert.equal(body[key], undefined, `${key} equals the old image default and must be absent`);
  }
  assert.equal(body.Hostname, undefined, 'the auto-generated hostname (short container id) must be absent');
});

test('AC-5: user-set Cmd, Entrypoint, User, WorkingDir, ports, volumes and a custom Hostname are kept', async () => {
  const customCmd = ['-c', '/opt/adguardhome/conf/AdGuardHome.yaml', '-w', '/opt/adguardhome/work', '--verbose'];
  const customEntrypoint = ['/sbin/tini', '--', '/opt/adguardhome/AdGuardHome'];
  const fake = fakeDocker({
    container: containerInspect({
      config: {
        Hostname: 'adguard-primary',
        User: '1000:1000',
        WorkingDir: '/opt/adguardhome',
        Cmd: customCmd,
        Entrypoint: customEntrypoint,
        Env: ['TZ=Europe/Berlin', 'GOMAXPROCS=2', ...IMAGE_ENV],
        ExposedPorts: { ...IMAGE_EXPOSED, '8080/tcp': {} },
        Volumes: { ...IMAGE_VOLUMES, '/opt/adguardhome/logs': {} },
      },
    }),
  });
  await run(fake);
  const body = fake.createCall()?.body as Json;
  assert.ok(body, 'create was called with a body');

  assert.equal(body.Hostname, 'adguard-primary');
  assert.equal(body.User, '1000:1000');
  assert.equal(body.WorkingDir, '/opt/adguardhome');
  assert.deepEqual(body.Cmd, customCmd);
  assert.deepEqual(body.Entrypoint, customEntrypoint);
  assert.deepEqual(body.Env, ['TZ=Europe/Berlin', 'GOMAXPROCS=2']);
  assert.ok(body.ExposedPorts && '8080/tcp' in body.ExposedPorts, 'the user-exposed port 8080/tcp is kept');
  assert.ok(body.Volumes && '/opt/adguardhome/logs' in body.Volumes, 'the user-declared volume is kept');
});

// ---------------------------------------------------------------- AC-6

test('AC-6: when the pulled reference has the current image id, nothing is recreated and it rejects "Image is already up to date"', async () => {
  const fake = fakeDocker({ registry: { [REF]: OLD_IMAGE_ID } });
  let caught: unknown;
  try {
    await run(fake);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error, 'expected a rejection');
  assert.equal(caught.message, 'Image is already up to date');
  assert.deepEqual(fake.mutations(), ['pull:adguard/adguardhome|latest'], 'only the pull, no stop/rename/create/remove');
  assertUntouched(fake);
});

test('AC-6: a reference pinned by digest rejects with a message about the digest and is not pulled', async () => {
  const pinned = `adguard/adguardhome@sha256:${'7d'.repeat(32)}`;
  const fake = fakeDocker({ container: containerInspect({ image: pinned }) });
  await rejectsWith(run(fake), /digest/i);
  assert.deepEqual(fake.mutations(), [], 'no pull and nothing else');
  assertUntouched(fake);
});

// ---------------------------------------------------------------- AC-7

test('AC-7: when creating the new container fails, the old one is renamed back and started; it rejects with Docker\'s message', async () => {
  const message = 'invalid mount config for type "volume": invalid mount path: \'opt/adguardhome/work\' mount path must be absolute';
  const fake = fakeDocker({ createFails: { status: 400, message } });
  await rejectsWith(run(fake), message);

  assert.deepEqual(fake.mutations(), [
    'pull:adguard/adguardhome|latest',
    'stop:old',
    `rename:old->${NAME}-old-*`,
    `create:${NAME}`,
    `rename:old->${NAME}`,
    'start:old',
  ]);
  assert.equal(fake.containers.length, 1);
  const c = fake.find(NAME);
  assert.equal(c?.Id, OLD_ID, 'the old container has its name back');
  assert.equal(c?.State.Running, true, 'the old container runs again');
});

test('AC-7: when starting the new container fails, it is removed, the old one renamed back and started; it rejects with Docker\'s message', async () => {
  const message =
    'driver failed programming external connectivity on endpoint adguardhome (3e1f): Bind for 0.0.0.0:53 failed: port is already allocated';
  const fake = fakeDocker({ startFails: { status: 500, message } });
  await rejectsWith(run(fake), message);

  const ops = fake.mutations();
  assert.deepEqual(ops.slice(0, 4), ['pull:adguard/adguardhome|latest', 'stop:old', `rename:old->${NAME}-old-*`, `create:${NAME}`]);
  const failedStart = ops.indexOf('start:new');
  assert.ok(failedStart > 3, `start:new expected after create: ${JSON.stringify(ops)}`);
  assert.deepEqual(ops.slice(failedStart), ['start:new', 'remove:new', `rename:old->${NAME}`, 'start:old']);
  assert.ok(!ops.includes('remove:old'), 'the old container is never removed');
  assert.equal(fake.containers.length, 1, 'the new container is gone');
  const c = fake.find(NAME);
  assert.equal(c?.Id, OLD_ID);
  assert.equal(c?.State.Running, true);
});

test('AC-7: an error entry in the pull stream rejects with its message before the container is stopped', async () => {
  const message = 'manifest for adguard/adguardhome:latest not found: manifest unknown: manifest unknown';
  const fake = fakeDocker({ pullError: message });
  await rejectsWith(run(fake), message);
  assert.deepEqual(fake.mutations(), ['pull:adguard/adguardhome|latest']);
  assertUntouched(fake);
});

// ---------------------------------------------------------------- AC-8 (error mapping of the Docker client)

function failingTransport(code: string, message: string) {
  const calls: string[] = [];
  const transport = async (req: { method: string; path: string }) => {
    calls.push(`${req.method} ${req.path}`);
    throw Object.assign(new Error(message), { code, errno: -1, syscall: 'connect' });
  };
  return { transport, calls };
}

for (const [code, host, message] of [
  ['EACCES', 'unix:///var/run/docker.sock', 'connect EACCES /var/run/docker.sock'],
  ['ENOENT', 'unix:///run/user/1000/docker.sock', 'connect ENOENT /run/user/1000/docker.sock'],
  ['ECONNREFUSED', 'tcp://socket-proxy:2375', 'connect ECONNREFUSED 172.18.0.5:2375'],
]) {
  test(`AC-8: a transport error ${code} rejects with "Cannot reach Docker at ${host}: <reason>"`, async () => {
    const t = failingTransport(code, message);
    const docker = new DockerClient(host, { transport: t.transport });
    const text = await rejectsWith(updateContainer(docker, NAME, { now: () => T0, hostname: DASHBOARD_HOSTNAME }), `Cannot reach Docker at ${host}: `);
    assert.ok(text.startsWith(`Cannot reach Docker at ${host}: `), `message should start with the prefix: ${text}`);
    assert.ok(text.slice(`Cannot reach Docker at ${host}: `.length).trim().length > 0, `a reason follows: ${text}`);
    if (code === 'EACCES') assert.match(text, /group_add/, 'EACCES hints at group_add');
    assert.ok(t.calls.length >= 1, 'the transport was used');
    assert.ok(!t.calls.some((c) => /\/(stop|rename|start)\b|^DELETE/.test(c)), 'nothing destructive attempted');
  });
}

test('AC-8: Docker answering 404 for the container rejects with Container "<name>" not found', async () => {
  const fake = fakeDocker();
  await rejectsWith(updateContainer(fake.client(), 'agh-missing', { now: () => T0, hostname: DASHBOARD_HOSTNAME }), 'Container "agh-missing" not found');
  assert.deepEqual(fake.mutations(), []);
  assertUntouched(fake);
});

// ---------------------------------------------------------------- AC-9

for (const [label, hostname] of [
  ['the first 12 characters of', OLD_ID.slice(0, 12)],
  ['the full', OLD_ID],
]) {
  test(`AC-9: when the dashboard hostname is ${label} the target container id, it rejects without stopping anything`, async () => {
    const fake = fakeDocker();
    await rejectsWith(run(fake, { hostname }), /./);
    assertUntouched(fake);
  });
}

// ================================================================ review decisions R-1 to R-7 (comment on #50)

const START_ERROR =
  'driver failed programming external connectivity on endpoint adguardhome (3e1f): Bind for 0.0.0.0:53 failed: port is already allocated';
const CREATE_ERROR = 'invalid mount config for type "volume": invalid mount path: \'opt/adguardhome/work\' mount path must be absolute';

// ---------------------------------------------------------------- R-1 (AC-7): stop failures

for (const [label, fakeOpts, needle] of [
  [
    'Docker answers an error status',
    { fail: { 'stop:old': { status: 500, message: `cannot stop container: ${OLD_ID}: tried to kill container, but did not receive an exit event` } } },
    'tried to kill container, but did not receive an exit event',
  ],
  [
    'the stop request times out',
    { dropAnswer: { 'stop:old': { code: 'ETIMEDOUT', message: 'no answer from Docker within 300 s' } } },
    'no answer from Docker within 300 s',
  ],
] as Array<[string, FakeOptions, string]>) {
  test(`AC-7 (R-1): when stopping fails (${label}), the old container is started again, nothing is renamed, created or removed, and it rejects with the stop error`, async () => {
    const fake = fakeDocker(fakeOpts);
    await rejectsWith(run(fake), needle);

    assert.deepEqual(fake.mutations(), ['pull:adguard/adguardhome|latest', 'stop:old', 'start:old']);
    const start = fake.calls.find((c) => c.op === 'start:old');
    assert.ok(
      start?.path === `/containers/${OLD_ID}/start` || start?.path === `/containers/${NAME}/start`,
      `start addresses the old container: ${start?.path}`,
    );
    assert.equal(fake.containers.length, 1);
    const c = fake.find(NAME);
    assert.equal(c?.Id, OLD_ID, 'the old container keeps its name');
    assert.equal(c?.State.Running, true, 'the old container runs (again)');
  });
}

// ---------------------------------------------------------------- R-2 (AC-7): independent rollback steps

test('AC-7 (R-2): when start and then removing the new container fail, the old one is still renamed back and started; the error names both', async () => {
  const fake = fakeDocker({
    startFails: { status: 500, message: START_ERROR },
    // Docker removes the new container, but the answer is lost.
    dropAnswer: { 'remove:new': { code: 'ECONNRESET', message: 'socket hang up while removing' } },
  });
  const text = await rejectsWith(run(fake), START_ERROR);

  const ops = fake.mutations();
  const failedStart = ops.indexOf('start:new');
  assert.ok(failedStart > 0, `start:new expected: ${JSON.stringify(ops)}`);
  assert.deepEqual(ops.slice(failedStart), ['start:new', 'remove:new', `rename:old->${NAME}`, 'start:old']);
  assert.ok(text.includes('socket hang up while removing'), `the failed removal is reported: ${text}`);
  assert.match(text, /remov|delet/i, `the failed rollback step is named: ${text}`);

  assert.equal(fake.containers.length, 1);
  const c = fake.find(NAME);
  assert.equal(c?.Id, OLD_ID, 'the old container has its name back');
  assert.equal(c?.State.Running, true, 'the old container runs again');
});

test('AC-7 (R-2): when renaming the old container back fails, it is still started; the error names the create error and the rename failure', async () => {
  const renameError = 'Error when allocating new name: Conflict. The container name "/adguardhome" is reserved';
  const fake = fakeDocker({
    createFails: { status: 400, message: CREATE_ERROR },
    fail: { [`rename:old->${NAME}`]: { status: 500, message: renameError } },
  });
  const text = await rejectsWith(run(fake), CREATE_ERROR);

  assert.deepEqual(fake.mutations(), [
    'pull:adguard/adguardhome|latest',
    'stop:old',
    `rename:old->${NAME}-old-*`,
    `create:${NAME}`,
    `rename:old->${NAME}`,
    'start:old',
  ]);
  assert.ok(text.includes(renameError), `the failed rename is reported: ${text}`);
  assert.equal(fake.containers.length, 1);
  assert.equal(fake.containers[0].Id, OLD_ID);
  assert.equal(fake.containers[0].State.Running, true, 'the old container runs again (under its temporary name)');
});

// ---------------------------------------------------------------- R-4 (AC-4): removal of the old container

test('AC-4 (R-4): when only the final removal of the old container fails, updateContainer resolves with the new container id', async () => {
  const fake = fakeDocker({
    fail: { 'remove:old': { status: 409, message: `removal of container ${OLD_ID} is already in progress` } },
  });
  const result = await run(fake);

  assert.equal(result, NEW_ID);
  assert.equal(fake.mutations().at(-1), 'remove:old', 'the removal was attempted');
  const current = fake.find(NAME);
  assert.equal(current?.Id, NEW_ID);
  assert.equal(current?.State.Running, true);
});

// ---------------------------------------------------------------- R-5 (AC-9): self-protection

for (const hostname of [OLD_ID.slice(0, 1), OLD_ID.slice(0, 4), OLD_ID.slice(0, 11)]) {
  test(`AC-9 (R-5): a dashboard hostname "${hostname}" shorter than 12 characters that prefixes the target id does not block the update`, async () => {
    const fake = fakeDocker();
    const result = await run(fake, { hostname });
    assert.equal(result, NEW_ID);
    assert.equal(fake.find(NAME)?.Id, NEW_ID);
    assert.equal(fake.mutations().at(-1), 'remove:old');
  });
}

test('AC-9 (R-5): a 12-hex-character dashboard hostname that prefixes the target id blocks the update', async () => {
  const fake = fakeDocker();
  await rejectsWith(run(fake, { hostname: OLD_ID.slice(0, 12) }), /./);
  assertUntouched(fake);
});

test('AC-9 (R-5): a target whose Config.Hostname equals the dashboard\'s custom hostname is refused without stopping anything', async () => {
  const fake = fakeDocker({ container: containerInspect({ config: { Hostname: 'dns-dashboard' } }) });
  await rejectsWith(run(fake, { hostname: 'dns-dashboard' }), /./);
  assertUntouched(fake);
});

test('AC-9 (R-5): a target with the dashboard\'s hostname is updated when it uses host networking', async () => {
  const container: Json = containerInspect({
    config: { Hostname: 'dns-dashboard' },
    networks: { host: { ...structuredClone(LAN_ENDPOINT), IPAMConfig: null, Aliases: null, IPAddress: '', Gateway: '' } },
  });
  container.HostConfig.NetworkMode = 'host';
  container.HostConfig.PortBindings = {};
  const fake = fakeDocker({ container });
  const result = await run(fake, { hostname: 'dns-dashboard' });
  assert.equal(result, NEW_ID);
  assert.equal(fake.find(NAME)?.Id, NEW_ID);
});

// ---------------------------------------------------------------- R-6 (AC-5): config fidelity

test('AC-5 (R-6): ExposedPorts and Volumes are diffed per key: image keys are absent, user-added keys are present', async () => {
  const fake = fakeDocker({
    container: containerInspect({
      config: {
        ExposedPorts: { ...IMAGE_EXPOSED, '8080/tcp': {} },
        Volumes: { ...IMAGE_VOLUMES, '/opt/adguardhome/logs': {} },
      },
    }),
  });
  await run(fake);
  const body = fake.createCall()?.body as Json;
  assert.ok(body, 'create was called with a body');
  assert.deepEqual(body.ExposedPorts, { '8080/tcp': {} }, 'only the user-added port');
  assert.deepEqual(body.Volumes, { '/opt/adguardhome/logs': {} }, 'only the user-added volume');
});

test('AC-5 (R-6): with NetworkMode container:<id> the create body has no Hostname, Domainname, ExposedPorts or NetworkingConfig and nothing is connected', async () => {
  const sidecarOf = `container:${'9a'.repeat(32)}`;
  const container: Json = containerInspect({
    config: {
      Hostname: 'agh-sidecar',
      Domainname: 'lan',
      ExposedPorts: { ...IMAGE_EXPOSED, '8080/tcp': {} },
    },
  });
  container.HostConfig.NetworkMode = sidecarOf;
  container.HostConfig.PortBindings = {};
  const fake = fakeDocker({ container });
  await run(fake);
  const body = fake.createCall()?.body as Json;
  assert.ok(body, 'create was called with a body');

  assert.equal(body.HostConfig?.NetworkMode, sidecarOf);
  for (const key of ['Hostname', 'Domainname', 'ExposedPorts', 'NetworkingConfig']) {
    assert.equal(body[key], undefined, `${key} must not be sent with NetworkMode ${sidecarOf}`);
  }
  assert.deepEqual(fake.connects, [], 'no network connect call');
  assert.ok(!fake.ops().some((op) => op.startsWith('connect:')), 'no network connect call');
  assert.equal(fake.find(NAME)?.Id, NEW_ID);
});

// ---------------------------------------------------------------- R-7 (AC-8): more unreachable errors

for (const [code, host, message] of [
  ['ENOTFOUND', 'tcp://socket-proxy:2375', 'getaddrinfo ENOTFOUND socket-proxy'],
  ['EHOSTUNREACH', 'tcp://10.0.0.7:2375', 'connect EHOSTUNREACH 10.0.0.7:2375'],
  ['ETIMEDOUT', 'tcp://10.0.0.7:2375', 'connect ETIMEDOUT 10.0.0.7:2375'],
  ['ECONNRESET', 'unix:///var/run/docker.sock', 'read ECONNRESET'],
]) {
  test(`AC-8 (R-7): a transport error ${code} rejects with "Cannot reach Docker at ${host}: <reason>"`, async () => {
    const t = failingTransport(code, message);
    const docker = new DockerClient(host, { transport: t.transport });
    const text = await rejectsWith(updateContainer(docker, NAME, { now: () => T0, hostname: DASHBOARD_HOSTNAME }), /./);
    assert.ok(text.startsWith(`Cannot reach Docker at ${host}: `), `message should start with the prefix: ${text}`);
    assert.ok(text.slice(`Cannot reach Docker at ${host}: `.length).trim().length > 0, `a reason follows: ${text}`);
    assert.ok(!t.calls.some((c) => /\/(stop|rename|start)\b|^DELETE/.test(c)), 'nothing destructive attempted');
  });
}

// ================================================================ probe decisions R-8 to R-10 (comment on #50)

// ---------------------------------------------------------------- R-8 (AC-5): anonymous volumes in HostConfig.Mounts

const COMPOSE_ANON_VOLUME = `5e8a1c${'7b'.repeat(29)}`;

/** Inspect data of a Compose-created container (Compose v5.8, Docker 29.10): an anonymous volume declared in HostConfig.Mounts. */
function composeAnonInspect(): Json {
  const container: Json = containerInspect();
  container.HostConfig.Binds = ['proj_data:/named:rw'];
  container.HostConfig.Mounts = [{ Type: 'volume', Target: '/anon', VolumeOptions: {} }];
  container.Mounts = [
    {
      Type: 'volume',
      Name: COMPOSE_ANON_VOLUME,
      Source: `/var/lib/docker/volumes/${COMPOSE_ANON_VOLUME}/_data`,
      Destination: '/anon',
      Driver: 'local',
      Mode: 'z',
      RW: true,
      Propagation: '',
    },
    {
      Type: 'volume',
      Name: 'proj_data',
      Source: '/var/lib/docker/volumes/proj_data/_data',
      Destination: '/named',
      Driver: 'local',
      Mode: 'rw',
      RW: true,
      Propagation: '',
    },
  ];
  return container;
}

test('AC-5 (R-8): a HostConfig.Mounts volume entry without Source (Compose anonymous volume) gets the old volume name as Source', async () => {
  const fake = fakeDocker({ container: composeAnonInspect() });
  await run(fake);
  const hc = fake.createCall()?.body?.HostConfig as Json;
  assert.ok(hc, 'create was called with a HostConfig');

  const mounts = (hc.Mounts ?? []) as Json[];
  const anon = mounts.filter((m) => m.Target === '/anon');
  assert.equal(anon.length, 1, `exactly one mount entry for /anon, got ${JSON.stringify(mounts)}`);
  assert.equal(anon[0].Type, 'volume');
  assert.equal(anon[0].Target, '/anon');
  assert.equal(anon[0].Source, COMPOSE_ANON_VOLUME, 'the old anonymous volume is re-attached by name (no fresh, empty volume)');
  assert.deepEqual(anon[0].VolumeOptions, {}, 'the rest of the entry is kept');

  assert.deepEqual(hc.Binds, ['proj_data:/named:rw'], 'Binds unchanged');
  assert.ok(!mounts.some((m) => m.Target === '/named'), `/named (already in Binds) is not added to Mounts: ${JSON.stringify(mounts)}`);
  assert.deepEqual(mounts, [{ Type: 'volume', Target: '/anon', VolumeOptions: {}, Source: COMPOSE_ANON_VOLUME }]);
});

test('AC-5 (R-8): HostConfig.Mounts volume entries with a Source and bind entries stay unchanged next to a completed anonymous one', async () => {
  const container = composeAnonInspect();
  const named = { Type: 'volume', Source: 'proj_cache', Target: '/cache', ReadOnly: true, VolumeOptions: { NoCopy: true } };
  const bind = { Type: 'bind', Source: '/srv/proj/conf', Target: '/conf', ReadOnly: true, BindOptions: { Propagation: 'rprivate' } };
  container.HostConfig.Mounts.push(structuredClone(named), structuredClone(bind));
  container.Mounts.push(
    {
      Type: 'volume',
      Name: 'proj_cache',
      Source: '/var/lib/docker/volumes/proj_cache/_data',
      Destination: '/cache',
      Driver: 'local',
      Mode: 'z',
      RW: false,
      Propagation: '',
    },
    { Type: 'bind', Source: '/srv/proj/conf', Destination: '/conf', Mode: '', RW: false, Propagation: 'rprivate' },
  );
  const fake = fakeDocker({ container });
  await run(fake);
  const hc = fake.createCall()?.body?.HostConfig as Json;
  assert.ok(hc, 'create was called with a HostConfig');

  const mounts = (hc.Mounts ?? []) as Json[];
  assert.deepEqual(mounts.filter((m) => m.Target === '/cache'), [named], 'the named volume entry is unchanged and not duplicated');
  assert.deepEqual(mounts.filter((m) => m.Target === '/conf'), [bind], 'the bind entry is unchanged and not duplicated');
  assert.deepEqual(
    mounts.filter((m) => m.Target === '/anon'),
    [{ Type: 'volume', Target: '/anon', VolumeOptions: {}, Source: COMPOSE_ANON_VOLUME }],
  );
  assert.equal(mounts.length, 3, `no further mounts: ${JSON.stringify(mounts)}`);
  assert.deepEqual(hc.Binds, ['proj_data:/named:rw'], 'Binds unchanged');
});

// ---------------------------------------------------------------- R-9 (AC-5): com.docker.compose.image label

const COMPOSE_LABELS_WITHOUT_IMAGE = Object.fromEntries(
  Object.entries(COMPOSE_LABELS).filter(([k]) => k !== 'com.docker.compose.image'),
);

/** The com.docker.compose.* labels of a label map, without com.docker.compose.image. */
function otherComposeLabels(labels: Json | undefined): Json {
  return Object.fromEntries(
    Object.entries(labels ?? {}).filter(([k]) => k.startsWith('com.docker.compose.') && k !== 'com.docker.compose.image'),
  );
}

test('AC-5 (R-9): a com.docker.compose.image label equal to the old image id becomes the new image id', async () => {
  const fake = fakeDocker();
  await run(fake);
  const labels = fake.createCall()?.body?.Labels as Json;
  assert.ok(labels, 'create was called with labels');
  assert.equal(labels['com.docker.compose.image'], NEW_IMAGE_ID);
  assert.deepEqual(otherComposeLabels(labels), COMPOSE_LABELS_WITHOUT_IMAGE, 'the other Compose labels are unchanged');
  assert.equal(labels['com.example.role'], 'dns-primary');
});

test('AC-5 (R-9): a com.docker.compose.image label holding another digest (containerd image store) is kept unchanged', async () => {
  const manifestDigest = `sha256:${'c3'.repeat(32)}`;
  const fake = fakeDocker({
    container: containerInspect({
      config: { Labels: { ...imageLabels('v0.107.59'), ...USER_LABELS, 'com.docker.compose.image': manifestDigest } },
    }),
  });
  await run(fake);
  const labels = fake.createCall()?.body?.Labels as Json;
  assert.ok(labels, 'create was called with labels');
  assert.equal(labels['com.docker.compose.image'], manifestDigest);
  assert.deepEqual(otherComposeLabels(labels), COMPOSE_LABELS_WITHOUT_IMAGE, 'the other Compose labels are unchanged');
});

test('AC-5 (R-9): a container without a com.docker.compose.image label gets none', async () => {
  const fake = fakeDocker({
    container: containerInspect({
      config: { Labels: { ...imageLabels('v0.107.59'), ...COMPOSE_LABELS_WITHOUT_IMAGE, 'com.example.role': 'dns-primary' } },
    }),
  });
  await run(fake);
  const labels = fake.createCall()?.body?.Labels as Json;
  assert.ok(labels, 'create was called with labels');
  assert.ok(!('com.docker.compose.image' in labels), `no com.docker.compose.image label expected: ${JSON.stringify(labels)}`);
  assert.deepEqual(otherComposeLabels(labels), COMPOSE_LABELS_WITHOUT_IMAGE, 'the other Compose labels are unchanged');
});

// ---------------------------------------------------------------- R-10 (AC-7): message after the rollback

for (const [label, fakeOpts, needle] of [
  ['starting the new container fails', { startFails: { status: 500, message: START_ERROR } }, START_ERROR],
  ['creating the new container fails', { createFails: { status: 400, message: CREATE_ERROR } }, CREATE_ERROR],
] as Array<[string, FakeOptions, string]>) {
  test(`AC-7 (R-10): when ${label} and the rollback succeeds, the error names Docker's error and says the previous container is running again`, async () => {
    const fake = fakeDocker(fakeOpts);
    const text = await rejectsWith(run(fake), needle);
    assert.match(text, /running again/i, `the message says the previous container runs again: ${text}`);

    const c = fake.find(NAME);
    assert.equal(c?.Id, OLD_ID);
    assert.equal(c?.State.Running, true, 'the old container really runs again');
  });
}

test('AC-7 (R-10): when starting the old container fails during the rollback, the error does not claim it is running again', async () => {
  const oldStartError = 'error while mounting volume: failed to mount local volume: no such file or directory';
  const fake = fakeDocker({
    startFails: { status: 500, message: START_ERROR },
    fail: { 'start:old': { status: 500, message: oldStartError } },
  });
  const text = await rejectsWith(run(fake), START_ERROR);
  assert.ok(text.includes(oldStartError), `the failed start of the old container is reported: ${text}`);
  assert.doesNotMatch(text, /running again/i, `the message must not claim the old container runs again: ${text}`);
  assert.equal(fake.find(NAME)?.State.Running, false, 'the old container is indeed not running');
});
