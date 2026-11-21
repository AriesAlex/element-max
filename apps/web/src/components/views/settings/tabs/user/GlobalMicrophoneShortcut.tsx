/*
Copyright 2026 Element Max contributors

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import React, { type KeyboardEvent, useEffect, useId, useState } from "react";

import PlatformPeg from "../../../../../PlatformPeg";
import { _t } from "../../../../../languageHandler";
import Field from "../../../elements/Field";
import { SettingsSubsection } from "../../shared/SettingsSubsection";

const setting = "Electron.microphoneShortcut";

interface Shortcut {
    accelerator: string;
    registered: boolean;
}

export function GlobalMicrophoneShortcut(): React.ReactNode {
    const platform = PlatformPeg.get();
    const supported = platform !== null && platform.supportsSetting(setting);
    const descriptionId = useId();
    const errorId = useId();
    const [shortcut, setShortcut] = useState<Shortcut>();
    const [saving, setSaving] = useState(false);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        if (supported)
            platform
                .getSettingValue(setting)
                .then(setShortcut)
                .catch(() => setFailed(true));
    }, [platform, supported]);

    if (!supported) return null;

    const onKeyDown = async (event: KeyboardEvent<HTMLInputElement>): Promise<void> => {
        const { code, key, ctrlKey, altKey, shiftKey, metaKey } = event;
        if (key === "Tab" || key === "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        if (saving || event.repeat || metaKey || event.getModifierState("AltGraph")) return;

        const standalone = /^(ScrollLock|Pause|F(?:[1-9]|1\d|2[0-4]))$/.test(code);
        const letterOrDigit = /^(Key[A-Z]|Digit[0-9])$/.test(code);
        if (!standalone && (!(ctrlKey || altKey) || !letterOrDigit)) return;

        const accelerator = [
            ctrlKey && "Ctrl",
            altKey && "Alt",
            shiftKey && "Shift",
            letterOrDigit ? code.slice(-1) : code,
        ]
            .filter(Boolean)
            .join("+");
        setSaving(true);
        setFailed(false);
        try {
            await platform.setSettingValue(setting, accelerator);
            setShortcut({ accelerator, registered: true });
        } catch {
            setFailed(true);
        } finally {
            setSaving(false);
        }
    };

    const error = failed || shortcut?.registered === false;
    return (
        <SettingsSubsection
            description={<span id={descriptionId}>{_t("settings|voip|microphone_shortcut_description")}</span>}
        >
            <Field
                element="input"
                label={_t("settings|voip|microphone_shortcut")}
                value={shortcut?.accelerator.replace("ScrollLock", "Scroll Lock") ?? ""}
                readOnly
                onKeyDown={onKeyDown}
                aria-describedby={error ? `${descriptionId} ${errorId}` : descriptionId}
            />
            {error && (
                <p id={errorId} role="alert">
                    {_t("settings|voip|microphone_shortcut_unavailable")}
                </p>
            )}
        </SettingsSubsection>
    );
}
