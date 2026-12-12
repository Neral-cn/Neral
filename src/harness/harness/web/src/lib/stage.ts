import type { MouseEvent } from 'react';
import { useSyncExternalStore } from 'react';

/** 舞台引擎对外的入口：页面想跳进某个项目时问它接不接管；工具箱和项目入库也由它驱动。 */
export interface StageEngine {
  enter(url: string): boolean;
  toggleToolbox(): void;
  intake(projectId: string, name: string): boolean;
}

let engine: StageEngine | null = null;

export function registerStage(next: StageEngine | null) {
  engine = next;
}

/**
 * 页面要跳进某个项目（或回到首页）时调用。
 * 返回 true 表示舞台接管了这次跳转：会先播「被吸入」，再由舞台完成跳转；
 * 返回 false 表示舞台没启用，页面照常自己跳。
 */
export function stageEnter(url: string) {
  return engine?.enter(url) ?? false;
}

/** 给项目链接用的点击处理：普通左键交给舞台，带修饰键的照常打开。 */
export function stageLink(url: string) {
  return (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (stageEnter(url)) event.preventDefault();
  };
}

// ---------- 工具箱弹窗：舞台决定开合与位置，界面只读状态 ----------
export interface ToolboxState {
  open: boolean;
  /** 弹窗左上角的位置（视口坐标） */
  x: number;
  y: number;
  /** 六芒星中心相对弹窗上沿的高度：弹窗左侧的尖角指向它 */
  notch: number;
}

let toolbox: ToolboxState = { open: false, x: 0, y: 0, notch: 0 };
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

export function setToolbox(next: ToolboxState) {
  toolbox = next;
  emit();
}
export const getToolbox = () => toolbox;
export function subscribeToolbox(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function useToolbox() {
  return useSyncExternalStore(subscribeToolbox, getToolbox);
}
/** 点六芒星、点角色、按 Esc 都走这里：打开或收起工具箱。 */
export function toggleToolbox() {
  engine?.toggleToolbox();
}

// ---------- 项目入库：箱子落进目录之前，目录里的项目行先不显示 ----------
export interface IntakeState {
  projectId: string;
  phase: 'hide' | 'show';
}

let intake: IntakeState | null = null;
export function setIntake(next: IntakeState | null) {
  if (intake === next) return;
  intake = next;
  emit();
}
export const getIntake = () => intake;
export function subscribeIntake(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function useIntake() {
  return useSyncExternalStore(subscribeIntake, getIntake);
}

/**
 * 项目第一次入库时调用：角色会抱起项目箱扔进项目目录。
 * 返回 true 表示舞台接管了（目录行会先隐藏，等箱子落地再显示）；false 表示舞台没启用或这个项目已经入库过。
 */
export function stageIntake(projectId: string, name: string) {
  return engine?.intake(projectId, name) ?? false;
}
