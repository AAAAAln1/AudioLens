use std::ffi::c_void;
use std::io::{Error, Result};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::ptr::{null_mut, read_unaligned};

type Ptr = *mut c_void;
const TOKEN_QUERY: u32 = 8;
const TOKEN_USER: u32 = 1;
const DACL_SECURITY_INFORMATION: u32 = 4;
// FILE_GENERIC_READ | FILE_GENERIC_WRITE。创建额外实例的位包含在通用写入中，
// 因此启动时必须占满所有实例，并始终复用而不释放单个槽位。
const PIPE_ACCESS: u32 = 0x0012_019f;

#[repr(C)]
pub(super) struct Attributes {
    size: u32,
    descriptor: Ptr,
    inherit: i32,
}

#[link(name = "advapi32")]
extern "system" {
    fn OpenProcessToken(process: Ptr, access: u32, token: *mut Ptr) -> i32;
    fn GetTokenInformation(token: Ptr, class: u32, data: Ptr, size: u32, used: *mut u32) -> i32;
    fn InitializeSecurityDescriptor(sd: Ptr, revision: u32) -> i32;
    fn InitializeAcl(acl: Ptr, size: u32, revision: u32) -> i32;
    fn AddAccessAllowedAce(acl: Ptr, revision: u32, mask: u32, sid: Ptr) -> i32;
    fn SetSecurityDescriptorDacl(sd: Ptr, present: i32, acl: Ptr, defaulted: i32) -> i32;
    fn SetSecurityDescriptorOwner(sd: Ptr, owner: Ptr, defaulted: i32) -> i32;
    fn GetKernelObjectSecurity(h: Ptr, info: u32, sd: Ptr, size: u32, used: *mut u32) -> i32;
    fn GetSecurityDescriptorDacl(
        sd: Ptr,
        present: *mut i32,
        acl: *mut Ptr,
        defaulted: *mut i32,
    ) -> i32;
    fn GetSecurityDescriptorOwner(sd: Ptr, owner: *mut Ptr, defaulted: *mut i32) -> i32;
    fn GetAce(acl: Ptr, index: u32, ace: *mut Ptr) -> i32;
    fn EqualSid(left: Ptr, right: Ptr) -> i32;
}

#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentProcess() -> Ptr;
}

fn check(ok: i32) -> Result<()> {
    if ok == 0 {
        return Err(Error::last_os_error());
    }
    Ok(())
}

// 绝对描述符引用 ACL 及 TOKEN_USER 内的 SID，三个缓冲区在创建期间保持地址稳定。
pub(super) struct Policy {
    user: Box<[u64; 64]>,
    _acl: Box<[u64; 64]>,
    sd: Box<[u64; 8]>,
}

impl Policy {
    pub(super) fn current() -> Result<Self> {
        let mut raw = null_mut();
        let mut user = Box::new([0u64; 64]);
        let mut acl = Box::new([0u64; 64]);
        let mut sd = Box::new([0u64; 8]);
        unsafe {
            check(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw))?;
            let token = OwnedHandle::from_raw_handle(raw);
            let data = user.as_mut_ptr().cast();
            check(GetTokenInformation(
                token.as_raw_handle(),
                TOKEN_USER,
                data,
                512,
                &mut 0,
            ))?;
            let sid = *data.cast::<Ptr>();
            let list = acl.as_mut_ptr().cast();
            let descriptor = sd.as_mut_ptr().cast();
            check(InitializeAcl(list, 512, 2))?;
            check(AddAccessAllowedAce(list, 2, PIPE_ACCESS, sid))?;
            check(InitializeSecurityDescriptor(descriptor, 1))?;
            check(SetSecurityDescriptorOwner(descriptor, sid, 0))?;
            check(SetSecurityDescriptorDacl(descriptor, 1, list, 0))?;
        }
        Ok(Self {
            user,
            _acl: acl,
            sd,
        })
    }

    pub(super) fn attributes(&mut self) -> Attributes {
        Attributes {
            size: size_of::<Attributes>() as u32,
            descriptor: self.sd.as_mut_ptr().cast(),
            inherit: 0,
        }
    }

    pub(super) fn verify(&self, handle: RawHandle) -> Result<()> {
        let mut storage = [0u64; 256];
        let sd = storage.as_mut_ptr().cast();
        let (mut acl, mut ace, mut owner) = (null_mut(), null_mut(), null_mut());
        let mut present = 0;
        unsafe {
            check(GetKernelObjectSecurity(
                handle,
                DACL_SECURITY_INFORMATION | 1,
                sd,
                2048,
                &mut 0,
            ))?;
            check(GetSecurityDescriptorOwner(sd, &mut owner, &mut 0))?;
            check(GetSecurityDescriptorDacl(
                sd,
                &mut present,
                &mut acl,
                &mut 0,
            ))?;
            let sid = *self.user.as_ptr().cast::<Ptr>();
            // ACL.AceCount 在偏移 4，唯一 ACE 须为无继承标记的 ACCESS_ALLOWED_ACE。
            if owner.is_null()
                || EqualSid(owner, sid) == 0
                || present == 0
                || acl.is_null()
                || read_unaligned(acl.byte_add(4).cast::<u16>()) != 1
            {
                return Err(Error::from_raw_os_error(5));
            }
            check(GetAce(acl, 0, &mut ace))?;
            if read_unaligned(ace.cast::<u16>()) != 0
                || read_unaligned(ace.byte_add(4).cast::<u32>()) != PIPE_ACCESS
                || EqualSid(ace.byte_add(8), sid) == 0
            {
                return Err(Error::from_raw_os_error(5));
            }
        }
        Ok(())
    }
}
