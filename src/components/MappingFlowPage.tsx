import { lazy, Suspense, useState, type CSSProperties } from 'react'
import { TriangleAlert } from 'lucide-react'
import type { InputId } from '../behaviorModel'
import { devices } from '../devices/index.ts'
import { RemoteControl } from '../devices/shared/RemoteControl'
import { AppErrorBoundary } from './AppErrorBoundary'
import { BatteryDebugControls } from './BatteryIndicator'
import { DeviceStatusCard } from './DeviceRail'
import { DeviceWorkspaceHeader } from '../devices/shared/DeviceWorkspaceHeader'
import { MouseInputModel, MouseControlPicker, MouseScopeSelector } from './MouseMapping'
import type { MappingPageProps } from './MappingPage'
import { defaultWorkflowSplitRatio } from './workflowSplitLayout'
import { MappingColumnSplitter } from './MappingColumnSplitter'
import { useMappingPanelWidths } from './mappingPanelLayout'

const WorkflowAxonkey = lazy(() =>
  import('./WorkflowAxonkey').then(mod => ({ default: mod.WorkflowAxonkey })),
) as typeof import('./WorkflowAxonkey').WorkflowAxonkey

export function MappingFlowPage({
  debugMode,
  selectedDeviceId,
  activeDeviceId,
  onOpenSettings,
  profileControls,
  selectBehaviorTarget,
  activeId,
  mappingMainRef,
  deviceStatus,
  isMouse,
  selectedBehavior,
  adjustPreviewBattery,
  editableButtons,
  pressedId,
  behaviors,
  onWorkflowChange,
  onRequestProfileSwitch,
  platform,
  toolbar,
  showMouseKeyGrid,
  behaviorEditorProps,
  remoteView,
  quickOverlayContext,
  inputWarnings,
}: MappingPageProps) {
  const [splitRatio, setSplitRatio] = useState(defaultWorkflowSplitRatio)
  const [toolboxCategory, setToolboxCategory] = useState('all')
  const panelLayout = useMappingPanelWidths(activeDeviceId ?? selectedDeviceId)
  return (
    <div
      className="mapping-page mapping-flow-page"
      style={
        {
          '--mapping-diagram-width':
            panelLayout.widths.diagram === undefined ? undefined : `${panelLayout.widths.diagram}px`,
        } as CSSProperties
      }
    >
      <div className={`mapping-workbench ${debugMode ? 'debug-mode' : ''}`}>
        <DeviceWorkspaceHeader
          deviceName={
            selectedDeviceId === 'mouse' ? '系统鼠标' : devices.find(device => device.id === selectedDeviceId)!.name
          }
          profileControls={profileControls}
          onOpenSettings={onOpenSettings}
        />
        <aside className="mapping-device-rail panel-surface">
          <DeviceStatusCard status={deviceStatus} />
          {isMouse ? (
            <MouseInputModel
              activeId={selectedBehavior.buttonId}
              warnings={inputWarnings}
              onSelect={id => {
                selectBehaviorTarget(id, 'click', false)
                mappingMainRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
              }}
            />
          ) : (
            <>
              {debugMode && <BatteryDebugControls onAdjust={adjustPreviewBattery} />}
              <div className="remote-stage">
                <div className="remote-art">
                  <RemoteControl
                    activeId={activeId}
                    pressedId={pressedId}
                    mappedIds={editableButtons
                      .filter(button => Object.values(behaviors[button.id]).some(list => list.length > 0))
                      .map(button => button.id)}
                    warnings={inputWarnings}
                    onSelect={id => selectBehaviorTarget(id as InputId, 'click')}
                    remoteView={remoteView}
                  />
                </div>
              </div>
            </>
          )}
        </aside>

        <MappingColumnSplitter panel="diagram" onResize={width => panelLayout.resize('diagram', width)} />
        <section ref={mappingMainRef} className="mapping-main" aria-label="设备映射流程图工作区">
          <AppErrorBoundary>
            <Suspense fallback={null}>
              <WorkflowAxonkey
                header={
                  <>
                    {' '}
                    <section className="key-picker" aria-labelledby="key-picker-title">
                      <div className="key-picker-head">
                        <div className="key-picker-heading">
                          <h2 id="key-picker-title">{behaviorEditorProps.button.label}</h2>
                          {behaviorEditorProps.button.icon === 'mic' && (
                            <span
                              className="key-picker-voice-guidance"
                              title="要按住说话，请将语音快捷键配在「单击」，「双击」「长按」留空。这样按下即保持、松开即释放；「长按」表示按住一段时间后触发行为。"
                            >
                              要按住说话，请将语音快捷键配在「单击」，「双击」「长按」留空
                            </span>
                          )}
                        </div>
                        {toolbar}
                      </div>
                      {inputWarnings?.[selectedBehavior.buttonId] && (
                        <div className="key-picker-mapping-warning" role="status">
                          <TriangleAlert size={14} aria-hidden="true" />
                          <span>{inputWarnings[selectedBehavior.buttonId]}，已自动跳过无效项</span>
                        </div>
                      )}
                      {isMouse && showMouseKeyGrid && (
                        <MouseControlPicker
                          activeId={selectedBehavior.buttonId}
                          onSelect={(id, trigger) => selectBehaviorTarget(id, trigger, false)}
                        />
                      )}
                    </section>
                    {isMouse && (
                      <div className="mouse-flow-context">
                        <MouseScopeSelector
                          behaviors={behaviors}
                          activeId={selectedBehavior.buttonId}
                          warnings={inputWarnings}
                          onSelect={id => selectBehaviorTarget(id, 'click', false)}
                        />
                        {behaviorEditorProps.button.inheritDefault && (
                          <span className="mouse-flow-inheritance">未配置的触发方式沿用任意位置</span>
                        )}
                      </div>
                    )}{' '}
                  </>
                }
                splitRatio={splitRatio}
                libraryWidth={panelLayout.widths.library}
                onLibraryWidthChange={width => panelLayout.resize('library', width)}
                onSplitRatioChange={setSplitRatio}
                platform={platform}
                button={behaviorEditorProps.button}
                sequences={behaviors[selectedBehavior.buttonId]}
                onChange={onWorkflowChange}
                onRequestProfileSwitch={onRequestProfileSwitch}
                toolboxCategory={toolboxCategory}
                onToolboxCategoryChange={setToolboxCategory}
                quickOverlayContext={quickOverlayContext}
              />
            </Suspense>
          </AppErrorBoundary>
        </section>
      </div>
    </div>
  )
}
