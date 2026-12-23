import * as React from 'react';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '../../../../test/testUtils';
import { MetadataSourceBadge } from './MetadataSourceBadge';

describe('MetadataSourceBadge', () => {
    it.each([
        ['trusted_sidecar', 'Source: trusted sidecar'],
        ['embedded', 'Source: embedded metadata'],
        ['workflow_default', 'Source: workflow default'],
        ['unknown', 'Source: unknown'],
    ])('exposes %s provenance through an accessible tooltip', (source, label) => {
        render(<MetadataSourceBadge source={source} />);

        const trigger = screen.getByRole('button', { name: label });
        fireEvent.click(trigger);

        expect(screen.getByRole('tooltip').textContent).toBe(label);
    });

    it.each([undefined, 'user_override'])('renders nothing for %s: an edited value carries the Edited label instead', (source) => {
        const { container } = render(<MetadataSourceBadge source={source} />);
        expect(container.firstChild).toBeNull();
    });
});
