import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { ProjectType } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"

import { startMakerHost } from "../src/server/index"

test("Desktop createProject initializes valid .fairy with Common+Main packages, seeds UI spec, publishes cleanly, and supports immediate SVG asset generation", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-create-proj-"))
  const dataDir = path.join(tempRoot, "maker-data")
  const workspaceRoot = path.join(tempRoot, "projects")
  await mkdir(workspaceRoot, { recursive: true })

  const host = await startMakerHost({
    port: 0,
    dataDir,
    desktopMode: true,
    headless: false,
  })
  const mcpClient = new Client({ name: "create-proj-test", version: "1.0.0" })
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", host.origin), {
    requestInit: { headers: { authorization: `Bearer ${host.token}` } },
  })
  await mcpClient.connect(transport)

  try {
    const summary = await host.desktop.createProject({
      parentDir: workspaceRoot,
      name: "NewRpgUI",
      projectType: "cocos",
      initialPackageName: "Lobby",
      initialComponentName: "LobbyMain",
      includeCommonPackage: true,
      designWidth: 1280,
      designHeight: 720,
      seedUiSpec: true,
    })

    assert.equal(summary.project.name, "NewRpgUI")
    assert.equal(summary.session.dirty, false)
    assert.deepEqual(
      summary.packages.map((p) => p.name).sort(),
      ["Common", "Lobby"],
    )
    const lobbyPkg = summary.packages.find((p) => p.name === "Lobby")!
    assert.equal(lobbyPkg.componentCount, 1)

    // Verify written .fairy parses cleanly with exact ProjectType & design size.
    const fairyPath = path.join(summary.session.canonicalProjectPath, "NewRpgUI.fairy")
    const doc = await new NodeIO().readProject(fairyPath)
    assert.equal(doc.getRoot().getProjectType(), ProjectType.CocosCreator)
    const lobbyComp = doc.getRoot().listPackages()
      .find((pkg) => pkg.getName() === "Lobby")
      ?.listComponents()
      .find((comp) => comp.getName() === "LobbyMain")
    assert.ok(lobbyComp)
    assert.equal(lobbyComp.getWidth(), 1280)
    assert.equal(lobbyComp.getHeight(), 720)
    assert.equal(lobbyComp.getExported(), true)

    // Verify initial UI spec was seeded for the new project.
    const spec = await host.desktop.getProjectSpec(summary.session.canonicalProjectPath)
    assert.equal(spec.enabled, true)
    assert.deepEqual(spec.commonPackages, ["Common"])
    assert.match(spec.layoutRules, /1280×720/)

    // Verify recent projects recorded it.
    const recent = host.desktop.listRecentProjects()
    assert.equal(recent[0]?.name, "NewRpgUI")
    assert.equal(recent[0]?.packageCount, 2)

    // Verify freshly created project publishes cleanly into an Artifact.
    const published = await host.desktop.publishProject(summary.session.sessionId, summary.session.revision)
    assert.ok(published.artifactId.startsWith("artifact_"))

    // Verify immediate zero-to-one asset generation inside the brand-new session.
    const svgRes = await mcpClient.callTool({
      name: "generate_svg_asset",
      arguments: {
        sessionId: summary.session.sessionId,
        expectedRevision: summary.session.revision,
        packageId: lobbyPkg.id,
        name: "btn_start",
        svg: '<svg viewBox="0 0 160 56" width="160" height="56"><rect x="2" y="2" width="156" height="52" rx="12" fill="#2563eb" stroke="#93c5fd" stroke-width="3"/></svg>',
        width: 160,
        height: 56,
        category: "button",
      },
    })
    assert.equal(svgRes.isError, undefined)
    const svgPayload = svgRes.structuredContent as {
      ok: boolean
      action: string
      resourceId: string
      path: string
      appliedScale9Grid: [number, number, number, number] | null
    }
    assert.equal(svgPayload.ok, true)
    assert.equal(svgPayload.action, "added")
    assert.equal(svgPayload.path, "/ai_generated/")
    assert.ok(svgPayload.resourceId)
    assert.ok(svgPayload.appliedScale9Grid)
  } finally {
    await mcpClient.close()
    await transport.close()
    await host.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test("Desktop createProject enforces overwrite protection, safe naming, private dataDir isolation, and allows empty pre-created directories", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-create-guard-"))
  const dataDir = path.join(tempRoot, "maker-data")
  const workspaceRoot = path.join(tempRoot, "projects")
  await mkdir(workspaceRoot, { recursive: true })

  // Non-empty directory must NEVER be overwritten.
  const occupiedDir = path.join(workspaceRoot, "ExistingApp")
  await mkdir(occupiedDir, { recursive: true })
  const sentinelPath = path.join(occupiedDir, "keep.txt")
  await writeFile(sentinelPath, "do-not-touch", "utf-8")

  // Empty pre-existing directory should succeed.
  const emptyDir = path.join(workspaceRoot, "PreCreatedEmpty")
  await mkdir(emptyDir, { recursive: true })

  const host = await startMakerHost({
    port: 0,
    dataDir,
    desktopMode: true,
    headless: false,
  })
  try {
    await assert.rejects(
      () => host.desktop.createProject({ parentDir: workspaceRoot, name: "ExistingApp" }),
      /已存在且不为空/,
    )
    assert.equal(await readFile(sentinelPath, "utf-8"), "do-not-touch")

    for (const badName of ["../escape", "CON", "bad:name", "."]) {
      await assert.rejects(
        () => host.desktop.createProject({ parentDir: workspaceRoot, name: badName }),
      )
    }

    await assert.rejects(
      () => host.desktop.createProject({ parentDir: dataDir, name: "InsideMakerData" }),
    )

    const emptyCreated = await host.desktop.createProject({
      parentDir: workspaceRoot,
      name: "PreCreatedEmpty",
      includeCommonPackage: false,
      seedUiSpec: false,
    })
    assert.equal(emptyCreated.packages.length, 1)
    assert.equal(emptyCreated.packages[0]?.name, "Main")
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})
