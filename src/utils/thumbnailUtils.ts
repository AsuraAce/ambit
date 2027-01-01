import { AIImage, Collection, isVideoAsset } from '../types';

/**
 * The URL to show an image's thumbnail from. A thumbnail file name is reused when the image is
 * overwritten, and the webview never reads a URL it already loaded again, so the URL carries the
 * image's time and size. Only for an `src`: never store, compare or parse the result.
 */
export const getThumbnailSrc = (image: AIImage): string => {
    const url = image.thumbnailUrl;
    // A video poster's file name already changes with its content.
    if (isVideoAsset(image) || !/^(https?:\/\/asset\.localhost\/|asset:)/.test(url)) return url;
    return `${url}?v=${image.timestamp}-${image.fileSize ?? 0}`;
};

type ThumbnailSource = Pick<Collection, 'customThumbnail' | 'thumbnail' | 'thumbnailSourceKind'> | null | undefined;

const matchesImageIdentity = (value: string | null | undefined, image: AIImage): boolean => {
    if (!value) return false;
    return value === image.id || value === image.url || value === image.thumbnailUrl;
};

export const isCollectionThumbnailImage = (image: AIImage, collection: ThumbnailSource): boolean => {
    if (!collection) return false;

    if (collection.customThumbnail) {
        return matchesImageIdentity(collection.customThumbnail, image);
    }

    if (collection.thumbnailSourceKind === 'customImage') {
        return false;
    }

    return matchesImageIdentity(collection.thumbnail, image);
};
