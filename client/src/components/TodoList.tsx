import React, { useEffect } from 'react';
import { CheckCircle2, Circle, Clock } from 'lucide-react';
import { GATEWAY_EVENT } from '@/config';

interface TodoListProps {
    sessionId: string;
    todos: any[];
    setTodos: (todos: any[]) => void;
}

export const TodoList: React.FC<TodoListProps> = ({ sessionId, todos, setTodos }) => {
    useEffect(() => {
        const handleSync = (event: Event) => {
            const detail = (event as CustomEvent).detail;
            // 全局事件总线只允许更新明确属于当前会话的 TODO。
            if (!detail || detail.sessionId !== sessionId) return;
            if (detail.method === 'todo/update' && Array.isArray(detail.params?.todos)) {
                setTodos(detail.params.todos);
            } else if (Array.isArray(detail.payload)) {
                setTodos(detail.payload);
            }
        };
        window.addEventListener(GATEWAY_EVENT, handleSync);
        return () => window.removeEventListener(GATEWAY_EVENT, handleSync);
    }, [sessionId, setTodos]);

    if (!Array.isArray(todos) || todos.length === 0) return null;
    return (
        <div className="px-2 py-1 border-b border-white/5 bg-[#000000] max-h-[109px] shrink-0 overflow-y-auto scrollbar-thin scrollbar-thumb-white/10 scrollbar-track-transparent select-none flex flex-col gap-0.5" data-testid="todo-list-container">
            <div className="flex items-center justify-between mb-1">
                <div className="flex items-center gap-1.5">
                    <div className="w-1 h-1 rounded-full bg-white/40 animate-pulse" />
                    <span className="text-[7px] font-black text-white/40 uppercase tracking-[0.2em]">任务流水线 (MISSION_PIPELINE)</span>
                </div>
                <div className="text-[7px] text-white/40 font-mono font-bold bg-white/5 px-1 rounded flex items-center gap-1">
                    <span className="text-white/20 select-none">DONE:</span>
                    {todos.filter(todo => todo.status === 'completed').length}/{todos.length}
                </div>
            </div>
            <div className="flex flex-col gap-[1px]">
                {todos.map(todo => (
                    <div
                        key={todo.id}
                        className={`flex items-center h-[14px] px-1 gap-2 transition-all duration-300 rounded-sm hover:bg-white/[0.02] ${todo.status === 'in-progress' ? 'bg-white/[0.03] translate-x-0.5' : ''}`}
                        data-testid={`todo-item-${todo.status}`}
                        title={`${todo.id} | ${todo.title}`}
                    >
                        <div className="shrink-0 flex items-center justify-center w-[10px]">
                            {todo.status === 'completed' ? <CheckCircle2 size={7} className="text-white/30" />
                                : todo.status === 'in-progress' ? <Clock size={7} className="text-white animate-spin" style={{ animationDuration: '3s' }} />
                                    : <Circle size={7} className="text-white/10" />}
                        </div>
                        <div className="flex-1 min-w-0 flex items-center gap-2">
                            <span className="font-mono text-[6px] text-white/30 tracking-tighter shrink-0 border-r border-white/5 pr-2">{String(todo.id || 'unknown').slice(0, 8)}</span>
                            <div className={`text-[8px] font-medium leading-none tracking-tight truncate ${todo.status === 'completed' ? 'text-white/30 line-through decoration-white/10' : todo.status === 'in-progress' ? 'text-white font-bold' : 'text-white/50'}`}>{todo.title}</div>
                        </div>
                    </div>
                ))}
            </div>
        </div>
    );
};
