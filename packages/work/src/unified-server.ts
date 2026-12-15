#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { HELMO_VERSION, prepareServer } from '@helmo/core';
import { loaded } from './build.js';
import { installationLine, requestedInstallation, requireInstallation } from './install.js';
import { Store } from './store.js';
import { registerDirectionCorrectionTools } from './direction-correction-tools.js';
import { Actor } from './types.js';
import { MAX_TOOL_INPUT_ELEMENTS, buildServer as registerWorkTools } from './tools.js';
import { loaded as roadmapLoaded } from '../../roadmap/dist/build.js';
import {
  installationLine as roadmapInstallationLine,
  requestedInstallation as requestedRoadmapInstallation,
  requireInstallation as requireRoadmapInstallation,
} from '../../roadmap/dist/install.js';
import { Store as RoadmapStore } from '../../roadmap/dist/store.js';
import { Actor as RoadmapActor } from '../../roadmap/dist/types.js';
import { buildServer as registerRoadmapTools } from '../../roadmap/dist/tools.js';

const argv = process.argv.slice(2);
const workInstall = requireInstallation(process.env, undefined, requestedInstallation(argv));
const roadmapInstall = requireRoadmapInstallation(process.env, undefined, requestedRoadmapInstallation(argv));
loaded();
roadmapLoaded();

const workActor: Actor | null = process.env['HELMO_ACTOR'] ? JSON.parse(process.env['HELMO_ACTOR']) as Actor : null;
const roadmapJson = process.env['ROADMAP_ACTOR'] ?? process.env['HELMO_ACTOR'];
const roadmapActor: RoadmapActor | null = roadmapJson ? JSON.parse(roadmapJson) as RoadmapActor : null;
const workStore = prepareServer(workInstall, () => new Store(workInstall.db, workInstall, workActor));
const roadmapStore = prepareServer(roadmapInstall, () => new RoadmapStore(roadmapInstall.db, roadmapInstall,
  (seat, project) => workStore.projectInMeeting(seat, project)));
// The installation's roadmap leader (H-2073), honoured only for this server's
// own pinned actor.
roadmapStore.pinLeader(process.env['ROADMAP_LEADER'], roadmapActor);

console.error(`Helmo MCP (stdio) — ${installationLine(workInstall, workStore.installationIdentity())}`);
console.error(`Roadmap — ${roadmapInstallationLine(roadmapInstall, roadmapStore.installationIdentity())}`);

// serveStdio, not server.connect(): it reads the client's opening and pins
// the connection to the era that client speaks — a 2025-11-25 `initialize`
// or a 2026-07-28 `server/discover` — from one factory (H-2531). A server
// connected by hand answers only the legacy era, and stays reachable only
// while every client keeps its fallback.
// The element ceiling is stated here too: this entry builds its own server, so
// the one buildServer() defaults to never reaches it (GHSA-46jr-4wx8-v453).
serveStdio(() => {
  const server = new McpServer({ name: 'helmo', version: HELMO_VERSION }, { maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS });
  registerWorkTools(workStore, workActor, server);
  registerRoadmapTools(roadmapStore, roadmapActor, roadmapInstall, server);
  registerDirectionCorrectionTools(server, workStore, roadmapStore, workActor, roadmapActor);
  return server;
});
