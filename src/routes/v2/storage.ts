import { Readable } from "stream";
import { optimizeImage } from "../../storage/optimize";
import { uploadFromStream } from "../../storage";
import { Router } from "../router";
import { getIdFromJWT, processAuthorizationHeader } from "../../auth/user";

Router.app.post("/upload", async (req, res) => {
    // Allow signed-in users (JWT) or anonymous creators holding a creation temp_key.
    // Completely open uploads are not allowed.
    const authorization = req.headers.authorization
    if (!authorization) {
        return res.status(401).send({ error: "Unauthorized" })
    }
    let allowed = false
    try {
        const user = await processAuthorizationHeader(authorization)
        if (user) allowed = true
    } catch {
        // fall through to temp_key check
    }
    if (!allowed) {
        const keyId = getIdFromJWT(authorization)
        allowed = !!keyId
    }
    if (!allowed) {
        return res.status(401).send({ error: "Unauthorized" })
    }

    // A creations slug when images are uploaded to a creation or a users handle when images are uploaded to a user profile.
    // forWhat becomes part of the storage path, so only allow simple path-safe characters. The client sends forWhat before the files.
    let uploadLocation = "misc"
    let files: {type: string, name: string, location: string}[] = []
    for await (const data of req.parts()) {
        if (data.type === "field") {
            if (data.fieldname === "forWhat") {
                uploadLocation = String(data.value ?? "").replace(/[^A-Za-z0-9_\-]/g, "_").slice(0, 100) || "misc"
            }
            continue
        }
        if(data.mimetype.includes("image")) {
            let file: Readable = data.file
            let filename = data.filename
            let mimetype = data.mimetype
            if(!data.mimetype.includes("svg")) {
                file = optimizeImage(data.file)
                mimetype = "image/webp"
                filename = (data.filename.replace(/\.[^.]+$/, "") || "image") + ".webp"
            }
            let location = await uploadFromStream(file, `images/${uploadLocation}`, filename, mimetype)
            files.push({type: "image", name: filename, location: location})
        } else {
            let location = await uploadFromStream(data.file, `files/${uploadLocation}`, data.filename, data.mimetype)
            files.push({type: "file", name: data.filename, location: location})
        }
    }
    res.send({
        files: files
    })
})
