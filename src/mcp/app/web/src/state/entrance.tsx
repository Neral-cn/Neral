import { createContext, useContext } from 'react';

/** 一次真实项目访问内的首次入场认领；切换项目、离开后重进会重建。 */
export interface ProjectEntrance {
  /** 工作台挂载后传入自身根元素，入场标记只附在该次挂载的元素上。 */
  enterWorkbench: (panel: HTMLElement) => void;
}

export const ProjectEntranceContext = createContext<ProjectEntrance | null>(null);

export const useProjectEntrance = () => useContext(ProjectEntranceContext);
