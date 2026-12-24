import { useEffect, useRef } from 'react'
import {
  createTaskRowClickController,
  type TaskRowClickContext,
  type TaskRowClickController
} from '../utils/task-row-click'

export function useTaskRowClick(context: TaskRowClickContext): TaskRowClickController {
  const contextRef = useRef(context)
  contextRef.current = context

  const controllerRef = useRef<TaskRowClickController | null>(null)
  if (!controllerRef.current) {
    controllerRef.current = createTaskRowClickController(() => contextRef.current)
  }

  useEffect(() => {
    if (!context.autoAttachOnClick) {
      controllerRef.current?.cancel()
    }
  }, [context.autoAttachOnClick])

  useEffect(
    () => () => {
      controllerRef.current?.cancel()
    },
    []
  )

  return controllerRef.current
}
