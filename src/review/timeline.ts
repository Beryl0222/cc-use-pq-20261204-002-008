import { DeskError, identifier } from '../episode/inputs.js';
import { overlapMillis } from '../episode/time.js';
import type { Finding } from '../language/findings.js';
import { current, type DeskState } from './state.js';

interface CueView {
  id: string;
  bounds: [number, number];
  lines: string[];
  issues: string[];
}

interface LineView {
  id: string;
  speaker: string;
  source: string;
  bounds: [number, number];
  cues: CueView[];
  coveredMillis: number;
  quality: number;
  manual: boolean;
  issues: string[];
}

interface SceneView {
  scene: string;
  bounds: [number, number];
  utterances: number;
  unmappedUtterances: number;
  distinctCues: number;
  dialogueMillis: number;
  coveredMillis: number;
  openIssues: number;
  blocks: number;
  lines: LineView[];
}

function lookup(issues: Finding[], key: 'cues' | 'utterances'): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const issue of issues) {
    for (const item of issue[key]) {
      const values = result.get(item) ?? [];
      values.push(issue.id);
      result.set(item, values);
    }
  }
  return result;
}

export function timeline(state: DeskState, selection?: string) {
  const version = current(state);
  const sceneId = selection === undefined ? undefined : identifier(selection, '场景');
  const { input, inspection } = version;
  const passed = new Set(state.decisions.filter(item => item.outcome === 'waive').map(item => item.finding));
  const pending = inspection.findings.filter(item => !passed.has(item.id));
  const lineIssues = lookup(pending, 'utterances');
  const cueIssues = lookup(pending, 'cues');
  const cues = new Map(input.track.cues.map(item => [item.id, item]));
  const linked = new Map(inspection.alignment.flatMap(row => row.utterances.map(id => [id, row] as const)));
  const scenes = new Map<string, SceneView>();
  const sceneCues = new Map<string, Set<string>>();
  const view = (id: string): CueView => {
    const subtitle = cues.get(id);
    if (!subtitle) {
      throw new DeskError('incomplete_alignment', '对齐引用的字幕已不可用');
    }
    return {
      id,
      lines: subtitle.lines,
      bounds: [subtitle.start, subtitle.end],
      issues: cueIssues.get(id) ?? [],
    };
  };
  for (const line of input.script.utterances) {
    if (sceneId !== undefined && line.scene !== sceneId) {
      continue;
    }
    let scene = scenes.get(line.scene);
    if (!scene) {
      scene = {
        scene: line.scene,
        bounds: [line.start, line.end],
        utterances: 0,
        unmappedUtterances: 0,
        distinctCues: 0,
        dialogueMillis: 0,
        coveredMillis: 0,
        openIssues: 0,
        blocks: 0,
        lines: [],
      };
      scenes.set(line.scene, scene);
      sceneCues.set(line.scene, new Set());
    }
    const row = linked.get(line.id);
    if (!row) {
      throw new DeskError('incomplete_alignment', '台词缺少对齐记录');
    }
    const coveredMillis = row.cues.reduce((total, id) => total + overlapMillis(line, cues.get(id)!), 0);
    scene.bounds[1] = line.end;
    scene.utterances++;
    scene.dialogueMillis += line.end - line.start;
    scene.coveredMillis += coveredMillis;
    if (!row.cues.length) {
      scene.unmappedUtterances++;
    }
    for (const id of row.cues) {
      sceneCues.get(line.scene)!.add(id);
    }
    scene.lines.push({
      id: line.id,
      speaker: line.speaker,
      source: line.source,
      bounds: [line.start, line.end],
      cues: row.cues.map(view),
      coveredMillis,
      quality: row.quality,
      manual: row.anchored,
      issues: lineIssues.get(line.id) ?? [],
    });
  }
  if (sceneId !== undefined && !scenes.size) {
    throw new DeskError('unknown_scene', '当前版本找不到指定场景');
  }
  for (const issue of pending) {
    const scene = issue.scene === null ? undefined : scenes.get(issue.scene);
    if (scene) {
      scene.openIssues++;
      if (issue.severity === 'block') {
        scene.blocks++;
      }
    }
  }
  for (const [id, scene] of scenes) {
    scene.distinctCues = sceneCues.get(id)!.size;
  }
  const unmappedCues = sceneId === undefined
    ? inspection.alignment.filter(row => !row.utterances.length).flatMap(row => row.cues.map(view))
    : [];
  return {
    episode: state.episode,
    locale: state.locale,
    revision: version.id,
    scenes: [...scenes.values()],
    unmappedCues,
  };
}
