import { createContext, useContext } from 'react'

export const TaskContext = createContext({ taskId: '', visible: false })
export const useTaskContext = () => useContext(TaskContext)
