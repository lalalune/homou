type InProject = { projectId: string | null }
type Projects = { id: string }[]

export const fitsProject = (x: InProject, projectId: string | null | undefined, projects: Projects) => !projectId || x.projectId === projectId || !projects.some(p => p.id === x.projectId)
export function shownPipeline<T extends InProject & { id: string }>(all: T[], { asked, saved, projectId, projects }: { asked: string | null; saved: string | null; projectId: string | null | undefined; projects: Projects }): T | undefined {
  const fitting = all.filter(p => fitsProject(p, projectId, projects))
  return all.find(p => p.id === asked) ?? fitting.find(p => p.id === saved) ?? fitting.find(p => projectId && p.projectId === projectId) ?? fitting[0]
}
