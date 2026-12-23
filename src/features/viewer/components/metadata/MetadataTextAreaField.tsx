import * as React from 'react';
import { Code, FileText, Pencil } from 'lucide-react';
import { MetadataSourceBadge } from './MetadataSourceBadge';
import { MetadataSectionHeader } from './MetadataSectionHeader';

type MetadataTextAreaKind = 'positivePrompt' | 'negativePrompt' | 'notes';

interface MetadataTextAreaFieldProps {
    kind: MetadataTextAreaKind;
    value: string;
    onChange: React.ChangeEventHandler<HTMLTextAreaElement>;
    onBlur?: React.FocusEventHandler<HTMLTextAreaElement>;
    source?: string;
    isDirty?: boolean;
    headerAction?: React.ReactNode;
    /** Floated top-right inside the read surface so the text wraps around it; hidden while editing. */
    badge?: React.ReactNode;
    status?: React.ReactNode;
    overlay?: React.ReactNode;
    /** A strip along the bottom of the box. It takes its height from the text, so the box keeps its size. */
    footer?: React.ReactNode;
    className?: string;
    readOnly?: boolean;
    /** Turns editing off for now; the edit button keeps its place, so nothing beside it moves. */
    editPaused?: boolean;
    readContent?: React.ReactNode;
    onCancelEdit?: (restoredValue: string) => void;
    /** The value the image holds. A change to it during an edit becomes the text Escape brings back. */
    savedValue?: string;
}

const FIELD_PRESENTATION = {
    positivePrompt: {
        label: 'Positive prompt',
        placeholder: 'Enter positive prompt...',
        icon: FileText,
        iconClassName: 'text-sage-500',
        heightClassName: 'h-32',
        boxClassName:
            'bg-white dark:bg-zinc-800/50 has-[textarea:focus]:border-sage-500 has-[textarea:focus]:ring-1 has-[textarea:focus]:ring-sage-500',
    },
    negativePrompt: {
        label: 'Negative prompt',
        placeholder: 'Enter negative prompt...',
        icon: FileText,
        iconClassName: 'text-red-400',
        heightClassName: 'h-24',
        boxClassName:
            'bg-white dark:bg-zinc-800/50 has-[textarea:focus]:border-red-400 has-[textarea:focus]:ring-1 has-[textarea:focus]:ring-red-400',
    },
    notes: {
        label: 'Notes',
        placeholder: 'Add your notes here...',
        icon: Code,
        iconClassName: 'text-gray-400',
        heightClassName: 'h-32',
        boxClassName:
            'bg-gray-50 dark:bg-zinc-800/30 has-[textarea:focus]:bg-white dark:has-[textarea:focus]:bg-zinc-800/50 has-[textarea:focus]:border-sage-500',
    },
} as const;

export const MetadataTextAreaField: React.FC<MetadataTextAreaFieldProps> = ({
    kind,
    value,
    onChange,
    onBlur,
    source,
    isDirty = false,
    headerAction,
    badge,
    status,
    overlay,
    footer,
    className = '',
    readOnly = false,
    editPaused = false,
    readContent,
    onCancelEdit,
    savedValue,
}) => {
    const field = FIELD_PRESENTATION[kind];
    const Icon = field.icon;
    const textareaId = React.useId();
    const dirtyClassName =
        isDirty && kind !== 'notes'
            ? 'border-ember-300 bg-ember-50/70 dark:border-ember-500/50 dark:bg-ember-500/10'
            : 'border-gray-200 dark:border-white/10';
    const [isEditing, setIsEditing] = React.useState(readContent === undefined);
    const editButtonRef = React.useRef<HTMLButtonElement>(null);
    const editStartValueRef = React.useRef(value);
    const restoreEditFocusRef = React.useRef(false);
    const showsReadSurface = readContent !== undefined && !isEditing;
    const canEdit = readContent !== undefined && !readOnly;
    if (editPaused && isEditing && readContent !== undefined) setIsEditing(false);

    React.useLayoutEffect(() => {
        if (!showsReadSurface || !restoreEditFocusRef.current) return;
        restoreEditFocusRef.current = false;
        editButtonRef.current?.focus();
    }, [showsReadSurface]);

    // Without this, Escape brings back text whose save failed after this edit began (#672).
    React.useEffect(() => {
        if (savedValue !== undefined) editStartValueRef.current = savedValue;
    }, [savedValue]);

    const handleBlur: React.FocusEventHandler<HTMLTextAreaElement> = (event) => {
        onBlur?.(event);
        if (readContent !== undefined && !event.defaultPrevented) setIsEditing(false);
    };

    const handleKeyDown: React.KeyboardEventHandler<HTMLTextAreaElement> = (event) => {
        if (event.key !== 'Escape' || readContent === undefined) return;
        event.preventDefault();
        onCancelEdit?.(editStartValueRef.current);
        restoreEditFocusRef.current = true;
        setIsEditing(false);
    };

    const handleStartEditing = () => {
        editStartValueRef.current = value;
        setIsEditing(true);
    };

    const editAction = canEdit ? (
        <button
            ref={editButtonRef}
            type="button"
            disabled={!showsReadSurface || editPaused}
            aria-label={'Edit ' + field.label}
            title={'Edit ' + field.label}
            onClick={handleStartEditing}
            className="rounded p-1.5 text-gray-500 transition-colors enabled:hover:bg-gray-100 enabled:hover:text-sage-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sage-500/50 disabled:opacity-40 dark:text-zinc-500 dark:enabled:hover:bg-white/5 dark:enabled:hover:text-sage-300"
        >
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
    ) : null;

    return (
        <div className={className}>
            <MetadataSectionHeader
                title={field.label}
                icon={Icon}
                iconClassName={field.iconClassName}
                labelFor={showsReadSurface ? undefined : textareaId}
                headingId={showsReadSurface ? textareaId + '-heading' : undefined}
                modified={source === 'user_override'}
                trailing={
                    headerAction || source || editAction ? (
                        <>
                            {headerAction}
                            {editAction}
                            <MetadataSourceBadge source={source} />
                        </>
                    ) : undefined
                }
                className="mb-2 min-h-5"
            />
            <div className="relative">
                <div
                    className={`flex w-full flex-col overflow-hidden rounded-xl border transition-colors has-[[role=textbox]:focus-visible]:ring-2 has-[[role=textbox]:focus-visible]:ring-sage-500/50 ${field.heightClassName} ${field.boxClassName} ${dirtyClassName}`}
                >
                    {showsReadSurface ? (
                        <div
                            role="textbox"
                            tabIndex={0}
                            aria-readonly="true"
                            aria-multiline="true"
                            aria-labelledby={textareaId + '-heading'}
                            className={`min-h-0 w-full flex-1 overflow-y-auto whitespace-pre-wrap break-words p-3 font-sans text-sm text-gray-800 outline-none dark:text-zinc-200 ${readOnly || editPaused ? 'cursor-default opacity-80' : ''}`}
                        >
                            {badge ? <span className="float-right ml-2 flex h-5 select-none">{badge}</span> : null}
                            {value ? readContent : <span className="text-gray-400">{field.placeholder}</span>}
                        </div>
                    ) : (
                        <textarea
                            id={textareaId}
                            aria-label={field.label}
                            value={value}
                            onChange={onChange}
                            onBlur={handleBlur}
                            onKeyDown={handleKeyDown}
                            autoFocus={readContent !== undefined}
                            readOnly={readOnly}
                            placeholder={field.placeholder}
                            className={`min-h-0 w-full flex-1 resize-none bg-transparent p-3 font-sans text-sm text-gray-800 outline-none placeholder:text-gray-400 dark:text-zinc-200 ${readOnly ? 'cursor-default opacity-80' : ''}`}
                        />
                    )}
                    {/* Before the footer, so Tab reaches it first. This box clips, so it must stay unpositioned:
                        the overlay is placed against the wrapper outside it. */}
                    {!showsReadSurface ? overlay : null}
                    {footer ? <div className="shrink-0 border-t border-gray-200 px-2 py-1.5 dark:border-white/10">{footer}</div> : null}
                </div>
                {status}
            </div>
        </div>
    );
};
