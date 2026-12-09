import { useCallback, useEffect, useMemo, useState, type ComponentProps } from 'react'
import { LikeC4Model } from '@likec4/core/model'
import { LikeC4Diagram, LikeC4ModelProvider } from '@likec4/diagram'
// LikeC4 样式含 @layer，不能被主应用的 Tailwind/PostCSS 再次处理。
// raw 注入只作用于独立预览窗口，避免影响主界面样式。
import likec4Styles from '@likec4/diagram/styles.css?raw'
import './likec4-preview.css'

type DiagramView = ComponentProps<typeof LikeC4Diagram>['view']
interface LikeC4Error { message: string; line?: number; sourceFsPath?: string }
interface LikeC4Snapshot {
  root: string
  updatedAt: number
  views: DiagramView[]
  modelData?: any
  errors: LikeC4Error[]
}

export function LikeC4PreviewApp() {
  const root = new URLSearchParams(window.location.search).get('root') || ''
  const [snapshot, setSnapshot] = useState<LikeC4Snapshot | null>(null)
  const [selectedViewId, setSelectedViewId] = useState('')
  const [refreshing, setRefreshing] = useState(false)

  useEffect(() => {
    let mounted = true
    const unsubscribe = window.electronAPI?.onLikeC4Snapshot((next: LikeC4Snapshot) => {
      if (!mounted || next.root !== root) return
      setSnapshot(next)
      setRefreshing(false)
      setSelectedViewId((current) => current || String(next.views[0]?.id || ''))
    })
    void window.electronAPI?.getLikeC4Snapshot(root).then((next: LikeC4Snapshot | null) => {
      if (mounted && next) {
        setSnapshot(next)
        setSelectedViewId((current) => current || String(next.views[0]?.id || ''))
      }
    })
    return () => {
      mounted = false
      unsubscribe?.()
    }
  }, [root])

  const views = useMemo(() => snapshot?.views || [], [snapshot])
  const selectedView = views.find((view: any) => String(view.id) === selectedViewId) || views[0]
  const likec4model = useMemo(() => {
    if (!snapshot?.modelData) return null
    try {
      return LikeC4Model.create(snapshot.modelData)
    } catch (error) {
      console.error('[LikeC4Preview] failed to create model', error)
      return null
    }
  }, [snapshot?.modelData])

  const refresh = useCallback(() => {
    if (!root) return
    setRefreshing(true)
    void window.electronAPI?.refreshLikeC4Preview(root).then(() => {
      window.setTimeout(() => setRefreshing(false), 1500)
    })
  }, [root])

  return (
    <div className="likec4-preview-shell" data-testid="likec4-preview-window">
      <style>{likec4Styles}</style>
      <header className="likec4-preview-toolbar">
        <div className="likec4-preview-title">
          <strong>LikeC4</strong>
          <span title={root}>{root ? `${root}/.c4` : '未指定工作区'}</span>
        </div>
        <div className="likec4-preview-actions">
          {views.length > 0 && (
            <select
              aria-label="选择架构视图"
              value={selectedView ? String((selectedView as any).id) : ''}
              onChange={(event) => setSelectedViewId(event.target.value)}
            >
              {views.map((view: any) => <option key={String(view.id)} value={String(view.id)}>{view.title || view.id}</option>)}
            </select>
          )}
          <button type="button" onClick={refresh} disabled={refreshing || !root}>
            {refreshing ? '刷新中…' : '刷新'}
          </button>
        </div>
      </header>

      {snapshot && snapshot.errors.length > 0 && (
        <div className="likec4-preview-errors" role="alert">
          <strong>模型存在 {snapshot.errors.length} 个问题</strong>
          {snapshot.errors.slice(0, 5).map((error, index) => (
            <div key={index}>{error.sourceFsPath || ''}{error.line ? `:${error.line}` : ''} {error.message}</div>
          ))}
        </div>
      )}

      <main className="likec4-preview-canvas">
        {selectedView && likec4model ? (
          <LikeC4ModelProvider likec4model={likec4model}>
            <LikeC4Diagram
              key={`${String((selectedView as any).id)}-${snapshot?.updatedAt || 0}`}
              view={selectedView}
              readonly={false}
              controls
              fitView
              enableSearch
              enableElementDetails
              enableRelationshipDetails
              pannable
              zoomable
            />
          </LikeC4ModelProvider>
        ) : (
          <div className="likec4-preview-empty" data-testid="likec4-preview-empty">
            <h2>暂无可显示的 LikeC4 视图</h2>
            <p>在工作区 <code>.c4/</code> 下创建模型，或在 Agent 中调用 <code>create_likec4_model</code>。</p>
            {snapshot?.errors.length ? <p>请先修复上方模型错误。</p> : null}
          </div>
        )}
      </main>
    </div>
  )
}
