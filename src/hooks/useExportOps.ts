import { useState, useCallback } from 'react';
import { AIImage } from '../types';
import { useToast } from './useToast';
import { isBrowserMockMode } from '../services/runtime';
import { getImagesByIds } from '../services/db/imageRepo';
import { refuseWriteDuringOwnerSwitch } from '../services/invoke/ownerSwitchGuard';

interface UseExportOpsProps {
    images: AIImage[];
}

export const useExportOps = ({ images }: UseExportOpsProps) => {
    const { addToast } = useToast();
    const [isExporting, setIsExporting] = useState(false);

    const exportImages = useCallback(
        async (filename: string, ids: Set<string> | string[], destinationFolder: string, onComplete?: () => void) => {
            if (isBrowserMockMode()) {
                addToast('Unavailable in browser mock mode.', 'info');
                return;
            }

            // Export re-reads rows through the owner-scoped views, which already belong to the target owner.
            if (refuseWriteDuringOwnerSwitch(addToast)) return;
            const idArray = Array.from(ids);
            if (idArray.length === 0 || !destinationFolder) return;

            setIsExporting(true);
            try {
                let targetImages = images.filter((img) => idArray.includes(img.id));

                if (targetImages.length < idArray.length) {
                    targetImages = await getImagesByIds(idArray);
                }

                if (targetImages.length === 0) {
                    addToast('No valid items found to export', 'error');
                    return;
                }

                const { exportImagesToZip } = await import('../services/exportService');
                const savedName = await exportImagesToZip(targetImages, destinationFolder, filename);
                addToast(`Exported to ${savedName}`, 'success');
                if (onComplete) onComplete();
            } catch (error) {
                console.error('Export error', error);
                addToast('Export failed', 'error');
            } finally {
                setIsExporting(false);
            }
        },
        [images, addToast]
    );

    return {
        isExporting,
        exportImages,
    };
};
