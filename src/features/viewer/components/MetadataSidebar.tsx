import * as React from 'react';
import { getEffectiveSourceKind, type AIImage, type Collection, type GeneratorTool, type SourceKind } from '../../../types';
import { getImageViewerTabs, type ViewerTabId } from '../hooks/viewerTabAvailability';
import type { PromptHighlightSpec } from '../utils/searchHighlights';
import { ImageDetailsTab } from './metadata/ImageDetailsTab';
import { MetadataInfoTab } from './metadata/MetadataInfoTab';
import { PhotoDetailsTab } from './metadata/PhotoDetailsTab';
import { ViewerSidebarShell } from './ViewerSidebarShell';
import { WorkflowInspector } from './WorkflowInspector';
import type { MetadataDisclosureController } from '../hooks/useMetadataDisclosureState';

type ImageViewerTab = ViewerTabId;

interface MetadataSidebarProps {
    image: AIImage;
    activeTab: ImageViewerTab;
    setActiveTab: (tab: ImageViewerTab) => void;
    collections: Collection[];
    availableTags: string[];
    modelOptions?: readonly string[];
    disclosure?: MetadataDisclosureController;
    notes: string;
    setNotes: (value: string) => void;
    promptValue: string;
    setPromptValue: React.Dispatch<React.SetStateAction<string>>;
    negativePromptValue: string;
    setNegativePromptValue: React.Dispatch<React.SetStateAction<string>>;
    onUpdateNotes?: (imageId: string, notes: string) => void;
    onUpdatePrompt?: (imageId: string, prompt: string) => void;
    onUpdateNegativePrompt?: (imageId: string, negativePrompt: string) => void;
    onUpdateModel?: (imageId: string, newModel: string) => void;
    onUpdateTool?: (id: string, tool: GeneratorTool) => void;
    onSetImageKind?: (imageId: string, sourceKindOverride: SourceKind | null) => void | Promise<void>;
    onSetCollectionMembership?: (imageId: string, collectionId: string, shouldBelong: boolean) => Promise<boolean>;
    onSearch: (term: string) => void;
    onClose: () => void;
    onRecoverMetadata?: () => void;
    onRevertMetadata?: (id: string) => void;
    onAIAnalysis: () => void;
    onGenerateVariations: () => void;
    isAnalyzing: boolean;
    onOpenAIResult?: () => void;
    palette: string[];
    isPaletteLoading: boolean;
    isLoading?: boolean;
    /** A quiet line above the sections, such as why full details are missing. */
    detailsNotice?: string;
    searchHighlights?: PromptHighlightSpec;
    onOpenReferencedImage?: (imageId: string) => Promise<boolean>;
}

export const MetadataSidebar: React.FC<MetadataSidebarProps> = ({
    image,
    activeTab,
    setActiveTab,
    collections,
    availableTags,
    modelOptions,
    disclosure,
    notes,
    setNotes,
    promptValue,
    setPromptValue,
    negativePromptValue,
    setNegativePromptValue,
    onUpdateNotes,
    onUpdatePrompt,
    onUpdateNegativePrompt,
    onUpdateModel,
    onUpdateTool,
    onSetImageKind,
    onSetCollectionMembership,
    onSearch,
    onClose,
    onRecoverMetadata,
    onRevertMetadata,
    onAIAnalysis,
    onGenerateVariations,
    isAnalyzing,
    onOpenAIResult,
    palette,
    isPaletteLoading,
    isLoading,
    detailsNotice,
    searchHighlights,
    onOpenReferencedImage,
}) => {
    const isGenerated = getEffectiveSourceKind(image) === 'generated';
    const tabs = getImageViewerTabs(image);
    const effectiveActiveTab = tabs.some((tab) => tab.id === activeTab) ? activeTab : 'metadata';

    return (
        <ViewerSidebarShell tabs={tabs} activeTab={effectiveActiveTab} onTabChange={setActiveTab} ariaLabel="Image viewer sections">
            {detailsNotice ? <p className="shrink-0 px-5 pt-4 text-xs text-gray-500 dark:text-zinc-400">{detailsNotice}</p> : null}
            {!isGenerated && effectiveActiveTab === 'metadata' ? (
                <PhotoDetailsTab key={image.id} image={image} isLoading={isLoading} />
            ) : null}

            {effectiveActiveTab === 'details' ? (
                <ImageDetailsTab
                    image={image}
                    collections={collections}
                    notes={notes}
                    setNotes={setNotes}
                    onUpdateNotes={onUpdateNotes}
                    onSetImageKind={onSetImageKind}
                    onSetCollectionMembership={onSetCollectionMembership}
                    palette={palette}
                    isPaletteLoading={isPaletteLoading}
                />
            ) : null}

            {isGenerated && effectiveActiveTab === 'metadata' ? (
                <MetadataInfoTab
                    image={image}
                    promptValue={promptValue}
                    setPromptValue={setPromptValue}
                    negativePromptValue={negativePromptValue}
                    setNegativePromptValue={setNegativePromptValue}
                    availableTags={availableTags}
                    modelOptions={modelOptions}
                    disclosure={disclosure}
                    onUpdatePrompt={onUpdatePrompt}
                    onUpdateNegativePrompt={onUpdateNegativePrompt}
                    onSearch={onSearch}
                    onClose={onClose}
                    onRecoverMetadata={onRecoverMetadata}
                    onRevertMetadata={onRevertMetadata}
                    onUpdateModel={onUpdateModel}
                    onUpdateTool={onUpdateTool}
                    onAIAnalysis={onAIAnalysis}
                    onGenerateVariations={onGenerateVariations}
                    isAnalyzing={isAnalyzing}
                    onOpenAIResult={onOpenAIResult}
                    isLoading={isLoading}
                    searchHighlights={searchHighlights}
                    onOpenReferencedImage={onOpenReferencedImage}
                />
            ) : null}

            {isGenerated && effectiveActiveTab === 'workflow' ? (
                <WorkflowInspector key={image.id} image={image} isImageLoading={isLoading} />
            ) : null}
        </ViewerSidebarShell>
    );
};
