import * as React from 'react';
import { useEffect, useRef } from 'react';
import { X, CheckCircle, AlertCircle, Info } from 'lucide-react';
import { ToastMessage } from '../../types';

interface ToastContainerProps {
    toasts: ToastMessage[];
    removeToast: (id: string) => void;
}

export const ToastContainer: React.FC<ToastContainerProps> = ({ toasts, removeToast }) => {
    return (
        <div
            // The video viewer leaves the keys to focused buttons inside this marker.
            data-toasts=""
            className="fixed bottom-8 left-1/2 -translate-x-1/2 z-[9999] flex flex-col items-center gap-3 pointer-events-none"
        >
            {toasts.map((toast) => (
                <ToastItem key={toast.id} toast={toast} onRemove={() => removeToast(toast.id)} />
            ))}
        </div>
    );
};

const ToastItem: React.FC<{ toast: ToastMessage; onRemove: () => void }> = ({ toast, onRemove }) => {
    const [isHovered, setIsHovered] = React.useState(false);
    const onRemoveRef = useRef(onRemove);
    const action = toast.action;

    useEffect(() => {
        onRemoveRef.current = onRemove;
    }, [onRemove]);

    useEffect(() => {
        if (isHovered) return;

        const timer = setTimeout(() => {
            onRemoveRef.current();
        }, 3000);
        return () => clearTimeout(timer);
    }, [isHovered]);

    const icons = {
        success: <CheckCircle className="w-4 h-4 text-sage-300" />,
        error: <AlertCircle className="w-4 h-4 text-red-300" />,
        info: <Info className="w-4 h-4 text-harbor-300" />,
        warning: <AlertCircle className="w-4 h-4 text-ember-300" />,
    };

    return (
        <div
            onMouseEnter={() => setIsHovered(true)}
            onMouseLeave={() => setIsHovered(false)}
            className="pointer-events-auto flex items-center gap-3 pl-4 pr-3 py-2.5 rounded-full border border-white/10 bg-zinc-900/80 backdrop-blur-md shadow-2xl text-white animate-in slide-in-from-bottom-4 zoom-in-95 duration-300 ease-spring transform transition-all hover:scale-[1.02]"
        >
            <div className="shrink-0">{icons[toast.type]}</div>

            <div className="flex items-center gap-3">
                <span className="text-sm font-medium tracking-tight">{toast.message}</span>

                {action && (
                    <button
                        onClick={(e) => {
                            e.stopPropagation();
                            action.onClick();
                            onRemove();
                        }}
                        className="px-2.5 py-1 rounded-full bg-white/10 hover:bg-white/20 text-[10px] font-black uppercase tracking-wider text-sage-400 hover:text-white transition-all border border-white/5 active:scale-95"
                    >
                        {action.label}
                    </button>
                )}
            </div>

            <button
                type="button"
                aria-label="Dismiss Notification"
                onClick={onRemove}
                className="ml-1 p-1 rounded-full hover:bg-white/10 text-gray-500 hover:text-white transition-colors"
            >
                <X className="w-3.5 h-3.5" />
            </button>
        </div>
    );
};
