#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { prepareServer } from '@helmo/core';
import { installationLine, requestedInstallation, requireInstallation } from './install.js';
import { Store } from './store.js';
import { Actor } from './types.js';
import { buildServer } from './tools.js';
import { loaded } from './build.js';

// Started by a service definition, so the assertion arrives on argv (H-2474),
// and the target is named on STDERR: stdout is the MCP protocol channel.
const install = requireInstallation(process.env, undefined, requestedInstallation(process.argv.slice(2)));
loaded();
const store = prepareServer(install, () => new Store(install.db, install));
console.error(`Roadmap MCP (stdio) — ${installationLine(install, store.installationIdentity())}`);

// Falls back to HELMO_ACTOR so an estate that already provisions per-agent
// identity for Helmo loops needs no second variable.
const envJson = process.env['ROADMAP_ACTOR'] ?? process.env['HELMO_ACTOR'];
const envActor: Actor | null = envJson ? (JSON.parse(envJson) as Actor) : null;
// The installation's leader (H-2073), honoured only for this server's own
// pinned actor.
store.pinLeader(process.env['ROADMAP_LEADER'], envActor);

// serveStdio, not server.connect(): it reads the client's opening and pins
// the connection to the era that client speaks — a 2025-11-25 `initialize`
// or a 2026-07-28 `server/discover` — from one factory (H-2531). A server
// connected by hand answers only the legacy era, and stays reachable only
// while every client keeps its fallback.
serveStdio(() => buildServer(store, envActor, install));
