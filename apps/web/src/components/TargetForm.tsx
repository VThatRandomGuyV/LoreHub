/**
 * An owner's form for a build target (docs/builds.md, "Letting owners set up builds"): a new one
 * for a platform the operator allowed, or other settings for one that is there.
 *
 * The page may ask for the builds again while the form is open, and does when "Refresh versions" is
 * pressed. Only the versions to choose from follow that: what was typed and chosen stays. What is
 * sent names the setup that the form was opened with, so that LoreHub can refuse it when anything
 * has changed since.
 */
import { useState, type FormEvent } from "react";
import { Button, FormControl, Select, TextInput } from "@primer/react";
import { SyncIcon } from "@primer/octicons-react";
import type { BuildSetup, BuildTarget } from "@lorehub/api-types";
import { engineName, platformName, projectDirectory, setupNote, targetName, versionChoices } from "../lib/builds.ts";
import { visibleName } from "../lib/text.ts";
import { useApi, useBuildsChanged } from "../queries.ts";
import type { BuildsOf } from "./Builds.tsx";
import { ErrorView } from "./States.tsx";

/** `target`: the one to change, or null to add one. `onClose` gets what to say after a save, or null. */
export function TargetForm({ of, setup, target, onClose }: { of: BuildsOf; setup: BuildSetup; target: BuildTarget | null; onClose: (saved: string | null) => void }) {
  const api = useApi(), changed = useBuildsChanged(of.server, of.repo);
  const [opened] = useState(setup);
  const current = target && opened.editable.find(e => e.target === target.id);
  const [platform, setPlatform] = useState(target?.platform ?? opened.addable[0] ?? "");
  const [chosen, setVersion] = useState(target?.engineVersion ?? setup.engineVersions[0] ?? null);
  const [directory, setDirectory] = useState(current?.projectDir ?? "");
  const [preset, setPreset] = useState(current?.preset ?? "");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [refresh, setRefresh] = useState<"never" | "running" | "done" | "failed">("never");

  const engine = engineName(opened.engine), installed = setup.engineVersions, version = chosen ?? installed[0] ?? "";
  if (chosen === null && version !== "") setVersion(version); // the first one there is, once there is one; it stays when others appear
  const refreshVersions = async () => {
    if (refresh === "running") return;
    setRefresh("running");
    setRefresh(await changed({ throwOnError: true }).then(() => "done" as const, () => "failed" as const));
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const projectDir = projectDirectory(directory);
    setProblem(projectDir === null ? "Write a path inside the repository, such as game or client/game." : null);
    if (projectDir === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      const settings = { version: opened.version, engineVersion: version, projectDir, ...(preset.trim() !== "" && { preset: preset.trim() }) };
      const saved = target === null ? await api.addBuildTarget(of.server, of.repositoryId, { ...settings, platform }) : await api.changeBuildTarget(of.server, of.repositoryId, target.id, settings);
      await changed();
      onClose(setupNote(saved));
    } catch (e) {
      setError(e);
      setBusy(false);
      await changed();
    }
  };

  const title = target === null ? "New build target" : `Settings for ${targetName(target)}`;
  return (
    <form className="flex flex-col gap-4 rounded-md border border-line bg-subtle p-4 text-sm" aria-label={title} onSubmit={e => void submit(e)}>
      <h3 className="text-base font-semibold break-words">{title}</h3>
      {target === null && (
        <FormControl>
          <FormControl.Label>Build for</FormControl.Label>
          <Select value={platform} onChange={e => setPlatform(e.target.value)} disabled={busy} autoFocus block>
            {opened.addable.map(p => <Select.Option key={p} value={p}>{platformName(p)}</Select.Option>)}
          </Select>
        </FormControl>
      )}
      {version !== "" && (
        <FormControl>
          <FormControl.Label>{engine} version</FormControl.Label>
          <Select value={version} onChange={e => setVersion(e.target.value)} disabled={busy} autoFocus={target !== null} block>
            {versionChoices(installed, version).map(c => <Select.Option key={c.version} value={c.version}>{c.label}</Select.Option>)}
          </Select>
          <FormControl.Caption>The versions installed on the builder. Use the one your project was last saved with, or a newer one.</FormControl.Caption>
        </FormControl>
      )}
      {installed.length === 0 && <p role="status">No connected builder has {engine} for this repository right now, so nothing can be saved. Refresh the versions once a builder runs, or ask your LoreHub administrator.</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="small" leadingVisual={SyncIcon} onClick={() => void refreshVersions()} disabled={busy}>Refresh versions</Button>
        <span role="status" className="text-xs text-muted">
          {refresh === "running" ? "Checking…" : refresh === "failed" ? "LoreHub could not be asked. Try again." : refresh === "never" ? "" : installed.length === 0 ? "None right now." : `Available now: ${installed.join(", ")}.`}
        </span>
      </div>
      <FormControl>
        <FormControl.Label>Project directory</FormControl.Label>
        <TextInput value={directory} maxLength={255} onChange={e => { setDirectory(e.target.value); setProblem(null); }} disabled={busy} placeholder="game" block />
        {problem !== null
          ? <FormControl.Validation variant="error">{problem}</FormControl.Validation>
          : <FormControl.Caption>The folder with project.godot. Leave it empty if that is the top of the repository.</FormControl.Caption>}
      </FormControl>
      <FormControl>
        <FormControl.Label>Export preset (optional)</FormControl.Label>
        <TextInput value={preset} maxLength={100} onChange={e => setPreset(e.target.value)} disabled={busy} block />
        <FormControl.Caption>Its name in the project's export settings. When empty, LoreHub takes the first one for this platform.</FormControl.Caption>
      </FormControl>
      {target === null && (
        <p className="text-xs text-muted">
          {opened.automatic ? "LoreHub will build every new head of" : "It is built when you ask for it, from"} <span className="font-medium text-fg">{visibleName(opened.branch)}</span>,
          {" "}for at most {opened.timeoutMinutes} {opened.timeoutMinutes === 1 ? "minute" : "minutes"} each time. Your administrator decides this.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" disabled={busy || !installed.includes(version)}>{busy ? "Saving…" : target === null ? "Add target" : "Save settings"}</Button>
        <Button type="button" onClick={() => onClose(null)} disabled={busy}>Cancel</Button>
      </div>
      <div aria-live="polite">{error !== null && <ErrorView error={error} />}</div>
    </form>
  );
}
